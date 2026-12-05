// Group chats on Node (spec section 11): the owner's message starts the group's run, which asks the members for turns
// one at a time (those addressed, or with Auto answer the member a model picks for a message naming no one, then
// whoever a member hands the next step to, within the turn budget); each turn is
// one answer from the member's own model and instructions, or a pass. One run per group at a time, under the lease
// `group:<id>`; a message sent while one runs is not taken, as on the Worker. Every change signals `group:<id>`, so open
// chats on any process read the thread again. Copied from the Worker's user/hub.ts (#groupFrame) and BotObject
// (groupTurn); their edges changed to the account's Postgres scope, the lease and the fanout.
import { accountModels, botModel, isPaused, type ModelsConfig, SettingsStore } from "@knightcode/bots-core/bots";
import {
	addressees,
	GROUP_EVENT,
	GROUP_TURN_BUDGET,
	groupEntries,
	groupOf,
	GroupTurns,
	handoffTarget,
	namedIn,
	pageOf,
	ROUTE_CONTEXT,
	type RouteMember,
	routedMember,
	routePrompt,
	splitHandoff,
	type TurnAnswer,
} from "@knightcode/bots-core/groups";
import { reachedCap } from "@knightcode/bots-core/billing";
import { modelHelper } from "@knightcode/bots-core/memory";
import { AccountState, readDoc } from "@knightcode/bots-core/account";
import { type Reactions, splitAttachments } from "@knightcode/bots-core/threads";
import { accountCredentials } from "@knightcode/bots-core/vault";
import { appendAccountEvent, LeaseHeldError, publish, topics, withLease } from "@knightcode/bots-db";
import type { ConversationView } from "@knightcode/bots-protocol";
import type { Database } from "@knightcode/bots-ports";
import type pg from "pg";

/** What a group's run runs on: the database, the account's models and the vault key. */
export interface BotGroupsConfig {
	pool: pg.Pool;
	database: Database;
	models: ModelsConfig;
	kek: CryptoKey;
}

/** How long one member may take over its turn. */
const TURN_MS = 120_000;
/** How long Auto answer's pick may take before the lead answers instead. */
const ROUTE_MS = 15_000;
/** The group run's lease; renewed while the run goes on. */
const GROUP_LEASE_MS = 60_000;

const leaseKey = (groupId: string) => `group:${groupId}`;

/** Whether a run of the group is going (in any process). */
export async function groupRunning(pool: pg.Pool, groupId: string): Promise<boolean> {
	const { rows } = await pool.query("SELECT 1 FROM leases WHERE key = $1 AND expires_at > now()", [leaseKey(groupId)]);
	return rows.length > 0;
}

/** The account document holding each group's reactions, by group id. */
export const GROUP_REACTIONS = "group-reactions";

/** The group's thread as the client sees it (a page, or the whole thread for a live view). */
export async function groupView(
	config: BotGroupsConfig,
	accountId: string,
	groupId: string,
	before?: string,
	limit = 50,
): Promise<ConversationView> {
	const entries = await config.database.account(accountId, async (sql) =>
		groupEntries(
			sql,
			groupId,
			(await readDoc<Record<string, Reactions>>(sql, accountId, GROUP_REACTIONS, () => ({})))[groupId] ?? {},
		),
	);
	return pageOf(entries, await groupRunning(config.pool, groupId), before, limit);
}

/** The group changed: its open chats read the thread again, and the sidebar row hears its new preview. */
export async function groupChanged(config: BotGroupsConfig, accountId: string, groupId: string): Promise<void> {
	await publish(config.pool, { topic: topics.group(groupId) });
	const group = await config.database.account(accountId, (sql) => groupOf(sql, accountId, groupId));
	if (group) await appendAccountEvent(config.pool, accountId, { kind: "group", group });
}

/**
 * The owner wrote in the group: their message is posted and the members take their turns. False when a run of the group
 * is already going (the message is not taken) or there is no such group. `posted` is the message as it is kept, with
 * the files the owner attached (withAttachedFiles); `text` alone decides who answers.
 */
export async function runGroup(
	config: BotGroupsConfig,
	accountId: string,
	groupId: string,
	text: string,
	posted = text,
): Promise<boolean> {
	const group = await config.database.account(accountId, (sql) => groupOf(sql, accountId, groupId));
	if (!group) return false;
	try {
		await withLease(config.pool, leaseKey(groupId), { ttlMs: GROUP_LEASE_MS }, async () => {
			const turns = new GroupTurns(config.database, accountId);
			await turns.post(groupId, "user", posted);
			const { rows } = await config.database.account(accountId, (sql) =>
				sql.query<{ id: string; name: string }>(
					"SELECT id, name FROM bots WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb))",
					[JSON.stringify(group.memberIds)],
				),
			);
			const names = new Map(rows.map((row) => [row.id, row.name] as const));
			await groupChanged(config, accountId, groupId);
			// A paused member sits this message out, as does one at a usage cap that stops the owner's own messages too; the
			// others answer.
			const paused = new Set(
				await config.database.account(accountId, async (sql) => {
					const out: string[] = [];
					for (const id of group.memberIds)
						if ((await isPaused(sql, accountId, id)) || (await reachedCap(sql, accountId, id, true))) out.push(id);
					return out;
				}),
			);
			const members = group.memberIds.filter((id) => !paused.has(id)).map((id) => ({ id, name: names.get(id) ?? id }));
			// Those the owner addressed, then whoever a member hands the next step to, within the group's turn budget.
			const queue = addressees(text, members, group.leadId);
			// Named by the owner (or everyone), or handed the next step: they answer rather than pass. The lead answering an
			// unaddressed message may still pass.
			const addressed = new Set(/@/.test(text) ? queue : []);
			// Auto answer: a message naming no one goes to the member a model picks; the lead when it picks none.
			if (group.autoAnswer && namedIn(text, members).length === 0 && members.length > 1) {
				const picked = await pickAnswerer(config, accountId, groupId, group.leadId, members, names, text);
				if (picked) {
					queue.splice(0, queue.length, picked);
					addressed.add(picked);
					await turns.post(groupId, GROUP_EVENT, `Auto answer picked ${names.get(picked) ?? picked}`);
					await groupChanged(config, accountId, groupId);
				}
			}
			for (let taken = 0; queue.length > 0 && taken < GROUP_TURN_BUDGET; taken++) {
				const member = queue.shift()!;
				const windingDown = taken >= GROUP_TURN_BUDGET - 2;
				const turn = await turns.requestTurn(
					groupId,
					member,
					{
						since: 0,
						peers: group.memberIds.filter((id) => id !== member).map((id) => names.get(id) ?? id),
						deadline: Date.now() + TURN_MS,
						windingDown,
					},
					(asked, request) =>
						groupTurn(config, accountId, asked, {
							group: group.name,
							peers: request.peers,
							since: request.since.map((message) => ({
								author: message.author === "user" ? "Owner" : (names.get(message.author) ?? message.author),
								text: message.text,
							})),
							windingDown: request.windingDown,
							addressed: addressed.has(asked),
						}),
				);
				const next = turn.handoff ? handoffTarget(turn.handoff, member, members) : undefined;
				if (next && !windingDown) {
					// The marker the owner sees, and the next member's turn.
					await turns.post(
						groupId,
						GROUP_EVENT,
						`${names.get(member) ?? member} handed the next step to ${names.get(next) ?? next}`,
					);
					addressed.add(next);
					queue.unshift(next);
				}
				await groupChanged(config, accountId, groupId);
			}
		});
	} catch (error) {
		if (error instanceof LeaseHeldError) return false;
		throw error;
	}
	// The run is over: open chats see it stop.
	await groupChanged(config, accountId, groupId);
	return true;
}

/**
 * Auto answer's pick for a message that names no member: one model call (the account's group judge, else the lead's own
 * model) given the members' names and purposes and the last few messages. Undefined, so the lead answers, when it picks
 * no one, names someone who is not a member, fails or takes too long.
 */
async function pickAnswerer(
	config: BotGroupsConfig,
	accountId: string,
	groupId: string,
	leadId: string,
	members: readonly { id: string; name: string }[],
	names: ReadonlyMap<string, string>,
	text: string,
): Promise<string | undefined> {
	try {
		const { route, model, history } = await config.database.account(accountId, async (sql) => {
			const route: RouteMember[] = [];
			for (const member of members) {
				const settings = await new SettingsStore(sql, accountId, member.id).read();
				route.push({ id: member.id, name: member.name, ...(settings.purpose ? { purpose: settings.purpose } : {}) });
			}
			const judge = (await new AccountState(sql, accountId).profile()).helperModels.groupJudge;
			const { rows } = await sql.query<{ author: string; text: string }>(
				"SELECT author, text FROM group_messages WHERE group_id = $1 AND author <> $2 ORDER BY seq DESC LIMIT $3",
				[groupId, GROUP_EVENT, ROUTE_CONTEXT + 1],
			);
			// What the messages say, without the files attached to them.
			const history = rows.reverse().map((row) => ({ ...row, text: splitAttachments(row.text).text }));
			return { route, model: judge ?? (await botModel(sql, leadId)), history };
		});
		if (!model) return undefined;
		// The newest row is the message being routed.
		const recent = history.slice(0, -1).map((row) => ({
			author: row.author === "user" ? "Owner" : (names.get(row.author) ?? row.author),
			text: row.text,
		}));
		const { system, user } = routePrompt(route, recent, text);
		const helper = modelHelper(
			accountModels(config.models, accountCredentials(config.database, config.kek, accountId)),
			model,
		);
		let timer: ReturnType<typeof setTimeout> | undefined;
		const answer = await Promise.race([
			helper(system, user),
			new Promise<string>((resolve) => (timer = setTimeout(() => resolve("LEAD"), ROUTE_MS))),
		]).finally(() => clearTimeout(timer));
		return routedMember(answer, route);
	} catch {
		return undefined;
	}
}

/**
 * A member's turn in a group chat: one answer from its own model and instructions to the messages since its last turn,
 * or a pass when it has nothing to add.
 */
export async function groupTurn(
	config: BotGroupsConfig,
	accountId: string,
	botId: string,
	input: {
		group: string;
		peers: string[];
		since: { author: string; text: string }[];
		windingDown: boolean;
		addressed?: boolean;
	},
): Promise<TurnAnswer> {
	const { settings, model } = await config.database.account(accountId, async (sql) => ({
		settings: await new SettingsStore(sql, accountId, botId).read(),
		model: await botModel(sql, botId),
	}));
	if (!model) throw new Error("this bot's model is unavailable");
	const helper = modelHelper(
		accountModels(config.models, accountCredentials(config.database, config.kek, accountId)),
		model,
	);
	const system = [
		`You are ${settings.name}${settings.purpose ? `, ${settings.purpose}` : ""}.`,
		...(settings.instructions ? [settings.instructions] : []),
		`You are in the group chat "${input.group}" with ${input.peers.join(", ")} and the owner.`,
		// Weak models read a transcript of "Name: text" lines as a script to continue, in anyone's voice.
		`Your name is ${settings.name}. In the transcript, lines starting "${settings.name}:" are your own earlier messages and "Owner:" is the owner. Speak only as yourself: never take another member's name or answer for them, and do not start your message with a name label.`,
		input.windingDown ? "The group's turns are almost spent: wrap up briefly." : "",
		input.addressed
			? "The owner addressed you (by name, or everyone): reply to the group yourself; do not PASS."
			: "Reply with your message to the group, or with exactly PASS if you have nothing to add.",
		input.windingDown
			? ""
			: "When the next step is another member's job, end your message with a last line `HANDOFF: <their name>` and they get the next turn.",
	]
		.filter(Boolean)
		.join("\n\n");
	const transcript = `${input.since.map((message) => `${message.author}: ${message.text}`).join("\n")}\n\n(Your turn now, ${settings.name}.)`;
	const raw = (await helper(system, transcript)).trim();
	// A label the model added anyway ("First: hi") is dropped.
	const text = raw.toLowerCase().startsWith(`${settings.name.toLowerCase()}:`)
		? raw.slice(settings.name.length + 1).trim()
		: raw;
	if (/^pass\.?$/i.test(text) || !text) return { pass: true };
	const { reply: said, handoff } = splitHandoff(text);
	// A handoff with nothing said still passes the turn on.
	return { reply: said || `Over to ${handoff}.`, ...(handoff ? { handoff } : {}) };
}
