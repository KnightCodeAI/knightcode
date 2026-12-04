// A bot's outward actions on Node, in whichever process holds the bot or answers for it: the gate's context (outside
// mark, Auto-Review's models, the adapters that deliver), the cards its view shows beside the transcript (host entries
// and approvals), and the signal that tells the process holding the bot its cards changed. The Worker's BotObject did
// this in the object (#gate, #builtinAdapter, #viewExtras, #refreshView); here every process builds the same context
// from Postgres, so an approval answered on one process is delivered there and shown by the holder.
import type { Approval } from "@knightcode/bots-protocol";
import type { WriteAdapter } from "@knightcode/bots-core/actions";
import {
	APPROVAL_TTL_MS,
	approvalSettings,
	botApprovals,
	clientApproval,
	type GateContext,
	clearOutside,
	isOutside,
	markOutside,
	type OutsideSource,
	RULES_ACTION,
	updateApprovalSettings,
} from "@knightcode/bots-core/approvals";
import { accountModels, botModel, meta, type ModelsConfig, noteOwnerRequest } from "@knightcode/bots-core/bots";
import type { PostFiles } from "@knightcode/bots-core/files";
import { chatsWaitingAfterCard } from "@knightcode/bots-core/channels";
import { addHostEntry, cardAnswerNote, hostEntries, type ViewExtras } from "@knightcode/bots-core/threads";
import type { ConnectorsConfig } from "@knightcode/bots-core/connectors";
import { accountCredentials } from "@knightcode/bots-core/vault";
import { appendAccountEvent, publish, topics } from "@knightcode/bots-db";
import { type Database, jobKeys, type Sql } from "@knightcode/bots-ports";
import type { JobAdder } from "../providers/jobs/graphile/index.ts";
import type { Harness } from "@knightcode/durable";
import type pg from "pg";
import { type BotChannelsConfig, emailWriteAdapter, tellWaitingChats } from "./channels.ts";
import { commentAsApp, type GithubAppConfig } from "../providers/source-control/github/index.ts";
import { connectorAdapter } from "./connectors.ts";
import { FLEET_ACTIONS, fleetAdapter } from "./fleet.ts";
import { type BotPaymentsConfig, purchaseAdapter, verifySpend } from "./payments.ts";
import { COMPUTER_ALLOWED_KEY, computerUseAdapter } from "./bot-computer.ts";
import { runGrant } from "./routines.ts";
import { vaultCallAdapter } from "./vault.ts";
import { codingRunAdapter, type CodingStartConfig } from "./coding.ts";
import { type BotMeetingsConfig, meetingJoinAdapter } from "../meetings/index.ts";
import { addInboxItem, notifyOwner, type PushKeys } from "./inbox.ts";

/** The provenance key of the run going now (the Worker's RUN_KEY). */
export const RUN_KEY = "current-run";

/**
 * Marked beside RUN_KEY when other people's text starts or enters the run (an email, a chat app, another bot, a
 * routine's event, a meeting, automatic preparation), not when the bot reads a page or an app itself: the computer asks
 * the owner before more use only after such text (bot-computer.ts), while every outside mark keeps its other checks.
 */
export const OTHERS_KEY = "current-run:others";

/**
 * Marks the run as started or entered by other people's text: RUN_KEY and OTHERS_KEY. Work it starts while neither lane
 * works starts clean first, so an earlier run's marks and the owner's yes to the computer do not carry over to it.
 */
export async function markFromOthers(sql: Sql, accountId: string, botId: string, source: OutsideSource): Promise<void> {
	if (!(await laneWorking(sql, botId))) await clearOutside(sql, botId, [RUN_KEY, OTHERS_KEY, COMPUTER_ALLOWED_KEY]);
	await markOutside(sql, accountId, botId, RUN_KEY, source);
	await markOutside(sql, accountId, botId, OTHERS_KEY, source);
}

/** What every process needs to decide, deliver and show a bot's actions. */
export interface BotActionsConfig {
	pool: pg.Pool;
	database: Database;
	models: ModelsConfig;
	kek: CryptoKey;
	/** Adapters for outward actions other topics register (channels), by tool. */
	adapters?: ReadonlyMap<string, WriteAdapter>;
	/** The account's connectors: their adapters deliver app tool calls (`<app>.<tool>`) and `bot.use_app`. */
	connectors?: ConnectorsConfig;
	/** The chat apps and mail: send_email's delivery, and the notice to a waiting chat when a card asks the owner. */
	channels?: BotChannelsConfig;
	/** The GitHub App: `github.comment` posts as the app through the account's installation. */
	githubApp?: GithubAppConfig;
	/** The harness of a bot open in this process, for the grant of its run; undefined elsewhere. */
	harnessOf?(botId: string): Harness | undefined;
	/** Queues and removes the backup delivery jobs. */
	jobs: Pick<JobAdder, "add" | "remove">;
	/**
	 * Hands the bot a note for the model only (the card shows the owner's answer): it starts the bot again, or waits
	 * behind its run. Given where a runner is (bots-api and bots-worker); without it the bot is not told.
	 */
	tellBot?(accountId: string, botId: string, note: string, requestId: string): Promise<void>;
	/** Web Push: a card waiting on the owner pushes to their devices. */
	push?: PushKeys;
	/** Payments: a purchase's passkey, and its credential once approved. Without it no purchase can be allowed. */
	payments?: BotPaymentsConfig;
	/** Development only: local origins vault credentials may be used with over plain HTTP. */
	devVaultOrigins?: readonly string[];
	/** Coding runs on the bots' computers: `coding.run` starts one. Without it no run starts. */
	coding?: CodingStartConfig;
	/** Meetings: `meeting.join` sends a note-taker into a call. Without a provider no call is joined. */
	meetings?: BotMeetingsConfig;
}

/** How long after approval the backup delivery fires: the direct delivery's own time and a margin. */
export const DELIVERY_BACKUP_MS = 2 * 60_000;

/**
 * Built-in adapters whose provider has not landed yet: the action is definitely not sent and will not be as things
 * stand, so it settles as failed and the bot tells the owner, as the Worker did without its mail binding or GitHub App.
 */
const NOT_SET_UP: Record<string, string> = {
	"email.send": "email sending is not set up",
	"github.comment": "The GitHub App is not set up.",
	"coding.run": "Coding runs are not set up.",
	"meeting.join": "Joining calls is not set up here.",
};

/** The adapter for `tool`: a registered one, a refusal for a known tool not set up, else the connectors' one. */
export function adapterFor(
	config: BotActionsConfig,
	accountId: string,
	botId: string,
	tool: string,
): WriteAdapter | undefined {
	const registered = config.adapters?.get(tool);
	if (registered) return registered;
	if (tool === "email.send" && config.channels)
		return emailWriteAdapter(config.channels.senders, config.database, accountId, botId);
	if (tool === "github.comment" && config.githubApp)
		return githubCommentAdapter(config.database, config.githubApp, accountId);
	if (tool === "computer.use") return computerUseAdapter(config, accountId, botId);
	if (tool === RULES_ACTION) return rulesAdapter(config, accountId);
	if (tool === "vault.call") return vaultCallAdapter(config, accountId, botId);
	if (tool === "coding.run" && config.coding) return codingRunAdapter(config.coding, accountId, botId);
	if (tool === "meeting.join" && config.meetings?.provider)
		return meetingJoinAdapter(config.meetings.provider, config.database, accountId, botId);
	if (tool === "payments.purchase" && config.payments)
		return purchaseAdapter(config.payments, config, accountId, botId);
	// A manager's change to a bot it manages, which the owner approved.
	if ((FLEET_ACTIONS as readonly string[]).includes(tool)) return fleetAdapter(config, accountId, botId, tool);
	const reason = NOT_SET_UP[tool];
	if (reason) return { id: tool, kind: "neither", send: async () => ({ ok: false, error: reason, retryable: false }) };
	return config.connectors ? connectorAdapter(config.connectors, config, accountId, botId, tool) : undefined;
}

/**
 * A change to the owner's rules they allowed: written only while the rules are still what the card showed as before
 * (a change made in between is not overwritten). Sending it again once written finds it written.
 */
function rulesAdapter(config: BotActionsConfig, accountId: string): WriteAdapter {
	return {
		id: RULES_ACTION,
		kind: "idempotent",
		send: async (action) => {
			const args = action.intent.args as { before: string; rules: string };
			try {
				return await config.database.account(accountId, async (sql) => {
					const current = ((await approvalSettings(sql, accountId)).rules ?? "").trim();
					if (current === args.rules) return { ok: true as const };
					if (current !== args.before)
						return {
							ok: false as const,
							error: "The rules changed after this was proposed; ask the owner again with the rules as they are now.",
							retryable: false,
						};
					await updateApprovalSettings(sql, accountId, { rules: args.rules });
					return { ok: true as const };
				});
			} catch (error) {
				return { ok: false, error: error instanceof Error ? error.message : String(error) };
			}
		},
	};
}

/** github.comment's delivery: a comment either lands or it does not, and one with an unknown outcome is never posted twice. */
function githubCommentAdapter(database: Database, app: GithubAppConfig, accountId: string): WriteAdapter {
	return {
		id: "github.comment",
		kind: "neither",
		send: async (action) => {
			const args = action.intent.args as { repo: string; number: number; body: string };
			// The installation this account holds (the one that sent the event).
			const { rows } = await database.account(accountId, (sql) =>
				sql.query<{ installation_id: string }>("SELECT installation_id FROM source_control_installations LIMIT 1"),
			);
			if (!rows[0]) return { ok: false, error: "The owner has not installed the GitHub App." };
			try {
				await commentAsApp(app, {
					installationId: rows[0].installation_id,
					repo: args.repo,
					number: args.number,
					body: args.body,
				});
				return { ok: true, confirmed: true };
			} catch (error) {
				return { ok: false, error: error instanceof Error ? error.message : String(error) };
			}
		},
	};
}

/** The gate's context for one bot. */
export function gateContext(config: BotActionsConfig, accountId: string, botId: string): GateContext {
	const { database } = config;
	return {
		database,
		accountId,
		botId,
		outside: () => database.account(accountId, (sql) => isOutside(sql, botId, RUN_KEY)),
		// A routine's grant, read from the harness of the process holding the bot (where the model's calls are gated).
		runGrant: async () => {
			const harness = config.harnessOf?.(botId);
			return harness ? runGrant(database, harness, accountId, botId) : undefined;
		},
		reviewer: async () => {
			const model = await database.account(accountId, (sql) => botModel(sql, botId));
			return (
				model && { models: accountModels(config.models, accountCredentials(database, config.kek, accountId)), model }
			);
		},
		adapterFor: (tool) => adapterFor(config, accountId, botId, tool),
		...(config.payments
			? {
					verifySpend: (digest: string, assertion: unknown) =>
						verifySpend(database, config.payments!.appOrigin, accountId, digest, assertion),
				}
			: {}),
		queueDelivery: (actionId) =>
			config.jobs.add(
				"action-delivery",
				{ botId, accountId, actionId },
				{ jobKey: jobKeys.actionDelivery(botId, actionId), runAt: new Date(Date.now() + DELIVERY_BACKUP_MS) },
			),
		settled: (actionId) => config.jobs.remove(jobKeys.actionDelivery(botId, actionId)),
		// An allowed action that cannot be done: the card says Allowed, so the bot tells the owner it did not happen.
		...(config.tellBot
			? {
					failed: (intent, error, outcome) =>
						config.tellBot!(
							accountId,
							botId,
							cardAnswerNote(
								outcome === "unknown"
									? `"${intent.title}" was allowed, but it was cut off while being sent (${error}), and whether it went through is unknown. It will not be sent again on its own. Tell the owner it may have run, so they can check before asking again.`
									: `"${intent.title}" was allowed but could not be done: ${error}. Tell the owner it did not happen.`,
							),
							`action-failed:${crypto.randomUUID()}`,
						),
				}
			: {}),
		// An allowed action went through while a chat app (or work sent through the API) still waits on its card: the
		// bot is told, so the answer that chat waits for says it is done. Without a waiting chat nothing more runs.
		...(config.tellBot
			? {
					done: async (intent) => {
						const waiting = await database.account(accountId, (sql) => chatsWaitingAfterCard(sql, botId));
						if (!waiting) return;
						await config.tellBot!(
							accountId,
							botId,
							cardAnswerNote(`"${intent.title}" was allowed and is done. Tell the owner in one short line.`),
							`action-done:${crypto.randomUUID()}`,
						);
					},
				}
			: {}),
		waiting: async (title, approval) => {
			await addInboxItem(config, accountId, { kind: "approval", botId, title, approvalId: approval.id });
			await cardsChanged(config.pool, botId);
			await appendAccountEvent(config.pool, accountId, { kind: "approval", approval });
			await notifyOwner(config, accountId, botId, "input", title);
			// A yes or no from the owner's chat answers it, except a purchase, which needs their passkey in the app.
			const purchase = approval.action.spend !== undefined || approval.why?.kind === "spend";
			if (config.channels)
				await tellWaitingChats(
					config.database,
					config.channels,
					accountId,
					botId,
					title,
					purchase ? false : "approval",
				);
		},
	};
}

/**
 * The owner's own words reached the bot (the app, or their own chat): what Auto-Review checks against, and a run they
 * start while the bot is idle starts clean of an earlier run's outside mark.
 */
export async function ownerSpoke(
	database: Database,
	accountId: string,
	botId: string,
	text: string,
	/** The bot's message the owner replied to, when they chose one. */
	answered?: string,
): Promise<void> {
	await database.account(accountId, async (sql) => {
		await noteOwnerRequest(sql, accountId, botId, text, answered);
		// A person's message starts a new chain of bot messages, even when it steers a run a bot started.
		await sql.query("DELETE FROM bot_meta WHERE bot_id = $1 AND key IN ('chain_hop', 'chain_intent')", [botId]);
		// The marks stay while either lane works (the chat's run, or a routine beside it).
		if (!(await laneWorking(sql, botId))) await clearOutside(sql, botId, [RUN_KEY, OTHERS_KEY, COMPUTER_ALLOWED_KEY]);
	});
}

/** Whether either of the bot's lanes works now: the chat's run, or a routine running beside it. */
async function laneWorking(sql: Sql, botId: string): Promise<boolean> {
	const { rows } = await sql.query<{ key: string; value: string }>(
		"SELECT key, value FROM bot_meta WHERE bot_id = $1 AND key IN ('status', 'alongside_routine')",
		[botId],
	);
	return rows.some(
		(row) => (row.key === "status" && row.value === "working") || (row.key === "alongside_routine" && row.value),
	);
}

/** Tells the process holding the bot (any process) that its cards changed, so its view shows them. */
export function cardsChanged(pool: pg.Pool, botId: string): Promise<void> {
	return publish(pool, { topic: topics.botCards(botId) });
}

/** Posts files in the bot's chat as its own message, with `text` beside them. */
export function postFiles(
	config: Pick<BotActionsConfig, "pool" | "database">,
	accountId: string,
	botId: string,
): PostFiles {
	return async (text, attachments) => {
		await config.database.account(accountId, (sql) =>
			addHostEntry(sql, accountId, botId, {
				kind: "message",
				id: `files-${crypto.randomUUID()}`,
				role: "assistant",
				text,
				createdAt: Date.now(),
				attachments,
			}),
		);
		await cardsChanged(config.pool, botId);
	};
}

/** What the bot's view shows beside the transcript: its host entries and its approvals as cards. */
export async function viewExtras(database: Database, accountId: string, botId: string): Promise<ViewExtras> {
	return database.account(accountId, async (sql) => {
		const approvals = await botApprovals(sql, botId);
		const cards = approvals.map((approval) => ({
			kind: "card" as const,
			id: `approval-${approval.id}`,
			createdAt: approval.expiresAt - APPROVAL_TTL_MS,
			card: { type: "approval" as const, approval: clientApproval(approval) as Approval },
		}));
		const cleared = await meta(sql, botId, "cleared_at");
		return {
			entries: [...(await hostEntries(sql, botId)), ...cards],
			reactions: JSON.parse((await meta(sql, botId, "reactions")) || "{}"),
			...(cleared ? { clearedAt: Number(cleared) } : {}),
		};
	});
}
