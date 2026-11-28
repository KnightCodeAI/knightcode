// Group chats (spec section 11): 2 to 10 bots and the user share one conversation; each bot keeps its own memory and
// computer. The group asks each relevant bot for a turn, giving it only the messages since its last turn, the other
// members and a deadline; a bot replies or passes. When the turn budget is spent, bots are told to wrap up. A result for
// a cancelled or superseded turn is rejected by its turn id, so a late answer never lands out of place. Copied from the
// Worker's team/groups.ts; its edge changed from D1 to `Database` in the account's scope, each step its own short
// transaction (a member's answer is a model call, which never holds a pooled connection).
import type { Database, Sql } from "@knightcode/bots-ports";

export type TurnOutcome = "sent" | "pass" | "skipped" | "timeout" | "cancelled" | "error";

export interface GroupMessage {
	seq: number;
	author: string;
	text: string;
	at: number;
}

export interface TurnRequest {
	since: GroupMessage[];
	peers: string[];
	deadline: number;
	windingDown: boolean;
}

/** What a member answers to its turn. */
export type TurnAnswer = { reply: string; handoff?: string } | { pass: true };

export type Asker = (member: string, request: TurnRequest, turnId: string) => Promise<TurnAnswer>;

export const MIN_MEMBERS = 2;
export const MAX_MEMBERS = 10;

/** The members a message names: those @mentioned, everyone for @everyone (or @all, @所有人); none otherwise. */
export function namedIn(text: string, members: { id: string; name: string }[]): string[] {
	if (/@(?:everyone|all)\b|@所有人/i.test(text)) return members.map((member) => member.id);
	return members
		.filter((member) => new RegExp(`@${member.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(text))
		.map((member) => member.id);
}

/** Who answers a message: those it names (namedIn), else the lead. */
export function addressees(text: string, members: { id: string; name: string }[], lead: string): string[] {
	const named = namedIn(text, members);
	return named.length > 0 ? named : [lead];
}

/** One account's group messages and turns. */
export class GroupTurns {
	readonly #database: Database;
	readonly #accountId: string;
	readonly #now: () => number;

	constructor(database: Database, accountId: string, now: () => number = Date.now) {
		this.#database = database;
		this.#accountId = accountId;
		this.#now = now;
	}

	#sql<T>(work: (sql: Sql) => Promise<T>): Promise<T> {
		return this.#database.account(this.#accountId, work);
	}

	async post(groupId: string, author: string, text: string): Promise<GroupMessage> {
		const at = this.#now();
		const { rows } = await this.#sql((sql) =>
			sql.query<{ seq: number }>(
				`INSERT INTO group_messages (account_id, group_id, seq, author, text, at)
				 VALUES ($1, $2, (SELECT COALESCE(MAX(seq), 0) + 1 FROM group_messages WHERE group_id = $2), $3, $4, $5) RETURNING seq`,
				[this.#accountId, groupId, author, text, at],
			),
		);
		return { seq: rows[0]!.seq, author, text, at };
	}

	async messages(groupId: string, afterSeq = 0): Promise<GroupMessage[]> {
		const { rows } = await this.#sql((sql) =>
			sql.query<{ seq: number; author: string; text: string; at: string }>(
				"SELECT seq, author, text, at FROM group_messages WHERE group_id = $1 AND seq > $2 ORDER BY seq",
				[groupId, afterSeq],
			),
		);
		return rows.map((row) => ({ ...row, at: Number(row.at) }));
	}

	/** Issues a turn for `member`, superseding any turn it still holds in this group. */
	async issue(groupId: string, member: string): Promise<string> {
		const turnId = `turn_${crypto.randomUUID()}`;
		await this.#sql(async (sql) => {
			await sql.query(
				"UPDATE group_turns SET state = 'superseded' WHERE group_id = $1 AND member = $2 AND state = 'open'",
				[groupId, member],
			);
			await sql.query(
				"INSERT INTO group_turns (turn_id, account_id, group_id, member, state, issued_at) VALUES ($1, $2, $3, $4, 'open', $5)",
				[turnId, this.#accountId, groupId, member, this.#now()],
			);
		});
		return turnId;
	}

	async cancel(turnId: string): Promise<void> {
		await this.#sql((sql) =>
			sql.query("UPDATE group_turns SET state = 'cancelled' WHERE turn_id = $1 AND state = 'open'", [turnId]),
		);
	}

	/** Closes an open turn; false when it was cancelled or superseded meanwhile (its result is then rejected). */
	async close(turnId: string, state: "answered" | "passed" | "timed_out" | "failed"): Promise<boolean> {
		const closed = await this.#sql((sql) =>
			sql.query("UPDATE group_turns SET state = $1 WHERE turn_id = $2 AND state = 'open'", [state, turnId]),
		);
		return closed.rowCount === 1;
	}

	/**
	 * Asks `member` for a turn and posts its reply, unless it passes. A member with nothing new since its last turn is
	 * skipped; a reply after the deadline, or for a turn cancelled or superseded meanwhile, is not posted.
	 */
	async requestTurn(
		groupId: string,
		member: string,
		options: { since: number; peers: string[]; deadline: number; windingDown: boolean },
		ask: Asker,
	): Promise<{ outcome: TurnOutcome; turnId?: string; handoff?: string }> {
		// Only what came after the member's own last message: it already answered everything before that, and given the
		// whole thread it would answer an old question again.
		const { rows } = await this.#sql((sql) =>
			sql.query<{ seq: number }>(
				"SELECT COALESCE(MAX(seq), 0) AS seq FROM group_messages WHERE group_id = $1 AND author = $2",
				[groupId, member],
			),
		);
		const since = (await this.messages(groupId, Math.max(options.since, rows[0]?.seq ?? 0))).filter(
			(message) => message.author !== member,
		);
		if (since.length === 0) return { outcome: "skipped" };
		const turnId = await this.issue(groupId, member);
		const timeout = Math.max(0, options.deadline - this.#now());
		let timer: ReturnType<typeof setTimeout> | undefined;
		let answer: TurnAnswer | "timeout";
		try {
			answer = await Promise.race([
				ask(
					member,
					{ since, peers: options.peers, deadline: options.deadline, windingDown: options.windingDown },
					turnId,
				),
				new Promise<"timeout">((resolve) => (timer = setTimeout(() => resolve("timeout"), timeout))),
			]);
		} catch {
			return { outcome: (await this.close(turnId, "failed")) ? "error" : "cancelled", turnId };
		} finally {
			clearTimeout(timer);
		}
		if (answer === "timeout")
			return { outcome: (await this.close(turnId, "timed_out")) ? "timeout" : "cancelled", turnId };
		if ("pass" in answer) return { outcome: (await this.close(turnId, "passed")) ? "pass" : "cancelled", turnId };
		// The turn must still be ours when the answer lands.
		if (!(await this.close(turnId, "answered"))) return { outcome: "cancelled", turnId };
		await this.post(groupId, member, answer.reply);
		return { outcome: "sent", turnId, ...(answer.handoff ? { handoff: answer.handoff } : {}) };
	}
}

/** The author of a row that is the group's own note (a handoff), not a member's message. */
export const GROUP_EVENT = "event";
/** Turns one owner message may set off, handoffs included, so a group cannot pass work round forever. */
export const GROUP_TURN_BUDGET = 8;

/**
 * A reply's last line may hand the next step to a member: "HANDOFF: Finley". Returns the reply without that line, and
 * the name when there is one.
 */
export function splitHandoff(text: string): { reply: string; handoff?: string } {
	const match = /\n?^[ \t]*HANDOFF:[ \t]*@?(.+?)[ \t]*$/im.exec(text);
	if (!match || text.slice(match.index + match[0].length).trim()) return { reply: text.trim() };
	return { reply: text.slice(0, match.index).trim(), handoff: match[1]!.replace(/[.*_`]+$/g, "").trim() };
}

/** The member a handoff names: by name, whatever its case; never the bot handing off. */
export function handoffTarget(name: string, from: string, members: { id: string; name: string }[]): string | undefined {
	const wanted = name.toLowerCase();
	return members.find(
		(member) => member.id !== from && (member.name.toLowerCase() === wanted || member.id.toLowerCase() === wanted),
	)?.id;
}
