// Group chats as the client sees them (spec section 11): the group (members, lead, turn budget) with its sidebar flags,
// and its thread from the group's messages (the user's, each bot's under its own name, the group's own notes) and the
// turns a bot passed on or let time out, in time order. Copied from the Worker's api/groups.ts (its queries) and
// team/group-view.ts; their edges changed from D1 to `Sql` in the account's scope.
import type { ConversationView, Entry, Group } from "@knightcode/bots-protocol";
import type { Sql } from "@knightcode/bots-ports";
import { AccountState, type GroupFlags } from "../account/state.ts";
import { splitAttachments } from "../threads/reply-context.ts";
import { GROUP_EVENT } from "./turns.ts";

type Row = {
	id: string;
	name: string;
	lead_bot: string;
	members: string[];
	turn_budget: number;
	created_at: string;
	preview: string | null;
};

/** The group's columns and its latest message's text. */
const COLUMNS =
	"id, name, lead_bot, members, turn_budget, created_at, (SELECT text FROM group_messages m WHERE m.group_id = bot_groups.id ORDER BY seq DESC LIMIT 1) AS preview";

/** A group's turn budget when it is made. */
const TURN_BUDGET = 12;

const toGroup = (row: Row, flags: GroupFlags = {}): Group => ({
	id: row.id,
	name: row.name,
	memberIds: row.members,
	leadId: row.lead_bot,
	turnBudget: row.turn_budget,
	...(flags.autoAnswer ? { autoAnswer: true } : {}),
	pinned: flags.pinned ?? false,
	unread: flags.unread ?? 0,
	needsYou: flags.needsYou ?? false,
	createdAt: Number(row.created_at),
	// The sidebar shows what the message says, never its file list.
	...(row.preview && splitAttachments(row.preview).text ? { preview: splitAttachments(row.preview).text } : {}),
});

/** The account's groups, oldest first, with their sidebar flags. */
export async function listGroups(sql: Sql, accountId: string): Promise<Group[]> {
	const flags = (await new AccountState(sql, accountId).sidebar()).groups;
	const { rows } = await sql.query<Row>(`SELECT ${COLUMNS} FROM bot_groups ORDER BY created_at`);
	return rows.map((row) => toGroup(row, flags[row.id]));
}

/** One group, or undefined when the account has none by that id. */
export async function groupOf(sql: Sql, accountId: string, groupId: string): Promise<Group | undefined> {
	const { rows } = await sql.query<Row>(`SELECT ${COLUMNS} FROM bot_groups WHERE id = $1`, [groupId]);
	return rows[0] && toGroup(rows[0], (await new AccountState(sql, accountId).sidebar()).groups[groupId]);
}

/** Makes a group; its id comes from its name. */
export async function createGroup(
	sql: Sql,
	accountId: string,
	fields: { name: string; memberIds: string[]; leadId: string },
): Promise<string> {
	const base =
		fields.name
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-|-$/g, "") || "group";
	const id = `${base}-${crypto.randomUUID().slice(0, 6)}`;
	await sql.query(
		"INSERT INTO bot_groups (id, account_id, name, lead_bot, members, turn_budget, created_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)",
		[id, accountId, fields.name, fields.leadId, JSON.stringify(fields.memberIds), TURN_BUDGET, Date.now()],
	);
	return id;
}

/** Changes a group's name, lead, members or turn budget. */
export async function updateGroup(
	sql: Sql,
	group: Group,
	patch: { name?: string; leadId?: string; memberIds?: string[]; turnBudget?: number },
): Promise<void> {
	await sql.query(
		"UPDATE bot_groups SET name = $1, lead_bot = $2, members = $3::jsonb, turn_budget = $4 WHERE id = $5",
		[
			patch.name ?? group.name,
			patch.leadId ?? group.leadId,
			JSON.stringify(patch.memberIds ?? group.memberIds),
			patch.turnBudget ?? group.turnBudget,
			group.id,
		],
	);
}

/** Deletes a group; its messages and turns go with it. */
export async function deleteGroup(sql: Sql, groupId: string): Promise<void> {
	await sql.query("DELETE FROM bot_groups WHERE id = $1", [groupId]);
}

/** The group's thread: its messages and the turns a bot passed on or let time out, in time order. */
export async function groupEntries(
	sql: Sql,
	groupId: string,
	reactions: Record<string, { emoji: string; count: number; mine: boolean }[]> = {},
): Promise<Entry[]> {
	const messages = await sql.query<{ seq: number; author: string; text: string; at: string }>(
		"SELECT seq, author, text, at FROM group_messages WHERE group_id = $1 ORDER BY seq",
		[groupId],
	);
	const turns = await sql.query<{ turn_id: string; member: string; state: string; issued_at: string }>(
		"SELECT turn_id, member, state, issued_at FROM group_turns WHERE group_id = $1 AND state IN ('passed', 'timed_out') ORDER BY issued_at",
		[groupId],
	);
	const entries: Entry[] = [
		...messages.rows.map((row): Entry => {
			const id = `${groupId}-${row.seq}`;
			// The group's own note (a handoff) is a line in the thread, not anyone's message.
			if (row.author === GROUP_EVENT) return { kind: "event", id, text: row.text, createdAt: Number(row.at) };
			// The owner's files ride ahead of their words, as in a bot's chat.
			const { text, files } = row.author === "user" ? splitAttachments(row.text) : { text: row.text };
			return {
				kind: "message",
				id,
				role: row.author === "user" ? "user" : "assistant",
				...(row.author === "user" ? {} : { botId: row.author }),
				text,
				...(files?.length ? { attachments: files } : {}),
				createdAt: Number(row.at),
				...(reactions[id]?.length ? { reactions: reactions[id] } : {}),
			};
		}),
		...turns.rows.map((row): Entry => ({
			kind: "turn",
			id: row.turn_id,
			botId: row.member,
			outcome: row.state === "passed" ? "pass" : "timeout",
			createdAt: Number(row.issued_at),
		})),
	];
	return entries.sort((a, b) => a.createdAt - b.createdAt);
}

/** A page of the thread: at most `limit` entries before `before`. */
export function pageOf(entries: Entry[], running: boolean, before?: string, limit = 50): ConversationView {
	const end = before ? entries.findIndex((entry) => entry.id === before) : entries.length;
	const stop = end < 0 ? entries.length : end;
	const start = Math.max(0, stop - limit);
	return { entries: entries.slice(start, stop), running, hasEarlier: start > 0 };
}
