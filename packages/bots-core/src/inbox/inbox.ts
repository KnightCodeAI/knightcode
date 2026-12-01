// The inbox (spec section 20): one list across all of the user's bots of everything waiting on them (approvals,
// questions, takeover requests, results marked for review, failed runs, suggestions) plus tasks. Items link to their
// place in the chat and can be pinned, marked done or marked read. Answering a card in chat clears its item. Copied
// from the Worker's inbox/inbox.ts; its edge changed from the user object's SQLite to `Sql` in the account's scope
// (`inbox_items`, `inbox_tasks`), and a task's title and due date are changed here as the user object did.
import type { InboxItem, InboxKind, Task } from "@knightcode/bots-protocol";
import type { Sql } from "@knightcode/bots-ports";
import { APPROVAL_TTL_MS } from "../approvals/approvals.ts";

type ItemRow = {
	id: string;
	kind: InboxKind;
	bot_id: string;
	title: string;
	detail: string | null;
	entry_id: string | null;
	approval_id: string | null;
	created_at: string | number;
	pinned: boolean;
	done: boolean;
	read: boolean;
};

type TaskRow = {
	id: string;
	title: string;
	owner_bot: string | null;
	status: Task["status"];
	due: string | number | null;
	source: Task["source"];
	created_at: string | number;
};

const toItem = (row: ItemRow): InboxItem => ({
	id: row.id,
	kind: row.kind,
	botId: row.bot_id,
	title: row.title,
	...(row.detail ? { detail: row.detail } : {}),
	...(row.entry_id ? { entryId: row.entry_id } : {}),
	...(row.approval_id ? { approvalId: row.approval_id } : {}),
	createdAt: Number(row.created_at),
	pinned: row.pinned,
	done: row.done,
	read: row.read,
});

const toTask = (row: TaskRow): Task => ({
	id: row.id,
	title: row.title,
	...(row.owner_bot ? { ownerBotId: row.owner_bot } : {}),
	status: row.status,
	...(row.due ? { due: Number(row.due) } : {}),
	source: row.source,
	createdAt: Number(row.created_at),
});

/** The kinds a bot cannot go on without: while one is open, the bot waits on the owner. */
const WAITING_KINDS = "('approval', 'question', 'takeover')";

/** What an item names when it is added. */
export interface InboxInput {
	kind: InboxKind;
	botId: string;
	title: string;
	detail?: string;
	entryId?: string;
	approvalId?: string;
}

/** The account's inbox and tasks. */
export class Inbox {
	readonly #sql: Sql;
	readonly #accountId: string;

	constructor(sql: Sql, accountId: string) {
		this.#sql = sql;
		this.#accountId = accountId;
	}

	/** Adds an item; an approval's item is added once however often its card is announced. */
	async add(item: InboxInput): Promise<InboxItem> {
		const id = `inbox_${crypto.randomUUID()}`;
		await this.#sql.query(
			`INSERT INTO inbox_items (id, account_id, kind, bot_id, title, detail, entry_id, approval_id, created_at)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (approval_id) DO NOTHING`,
			[
				id,
				this.#accountId,
				item.kind,
				item.botId,
				item.title.slice(0, 200),
				item.detail?.slice(0, 2_000) ?? null,
				item.entryId ?? null,
				item.approvalId ?? null,
				Date.now(),
			],
		);
		const { rows } = item.approvalId
			? await this.#sql.query<ItemRow>("SELECT * FROM inbox_items WHERE approval_id = $1", [item.approvalId])
			: await this.#sql.query<ItemRow>("SELECT * FROM inbox_items WHERE id = $1", [id]);
		return toItem(rows[0]!);
	}

	/** An approval no one answered within its lifetime can no longer be answered: it is not waiting on the owner. */
	async #closeExpired(now = Date.now()): Promise<void> {
		await this.#sql.query(
			"UPDATE inbox_items SET done = true WHERE kind = 'approval' AND NOT done AND created_at < $1",
			[now - APPROVAL_TTL_MS],
		);
	}

	/** Open items, pinned first, newest first; done items only when asked for. */
	async list(options: { includeDone?: boolean } = {}): Promise<InboxItem[]> {
		await this.#closeExpired();
		const { rows } = await this.#sql.query<ItemRow>(
			`SELECT * FROM inbox_items ${options.includeDone ? "" : "WHERE NOT done"} ORDER BY pinned DESC, created_at DESC`,
		);
		return rows.map(toItem);
	}

	/** One item, done or not. */
	async get(id: string): Promise<InboxItem | undefined> {
		const { rows } = await this.#sql.query<ItemRow>("SELECT * FROM inbox_items WHERE id = $1", [id]);
		return rows[0] ? toItem(rows[0]) : undefined;
	}

	/** Answering a card anywhere (chat, inbox, phone) clears its item; returns the bots whose items it cleared. */
	async resolveApproval(approvalId: string): Promise<string[]> {
		const { rows } = await this.#sql.query<{ bot_id: string }>(
			"UPDATE inbox_items SET done = true, read = true WHERE approval_id = $1 AND NOT done RETURNING bot_id",
			[approvalId],
		);
		return rows.map((row) => row.bot_id);
	}

	/** The same for a card that is not an approval (a question, a takeover request, a suggestion). */
	async resolveEntry(entryId: string): Promise<string[]> {
		const { rows } = await this.#sql.query<{ bot_id: string }>(
			"UPDATE inbox_items SET done = true, read = true WHERE entry_id = $1 AND NOT done RETURNING bot_id",
			[entryId],
		);
		return rows.map((row) => row.bot_id);
	}

	/** Bots with an open approval, question or takeover request: they wait on the owner. */
	async waiting(): Promise<Set<string>> {
		await this.#closeExpired();
		const { rows } = await this.#sql.query<{ bot_id: string }>(
			`SELECT DISTINCT bot_id FROM inbox_items WHERE NOT done AND kind IN ${WAITING_KINDS}`,
		);
		return new Set(rows.map((row) => row.bot_id));
	}

	/** Pins, marks done or marks read; the item as it now is, or undefined when there is none. */
	async mark(id: string, patch: { pinned?: boolean; done?: boolean; read?: boolean }): Promise<InboxItem | undefined> {
		const { rows } = await this.#sql.query<ItemRow>(
			"UPDATE inbox_items SET pinned = COALESCE($2, pinned), done = COALESCE($3, done), read = COALESCE($4, read) WHERE id = $1 RETURNING *",
			[id, patch.pinned ?? null, patch.done ?? null, patch.read ?? null],
		);
		return rows[0] ? toItem(rows[0]) : undefined;
	}

	/** Marks every unread item read at once; the items it changed. */
	async markAllRead(): Promise<InboxItem[]> {
		const { rows } = await this.#sql.query<ItemRow>("UPDATE inbox_items SET read = true WHERE NOT read RETURNING *");
		return rows.map(toItem);
	}

	/** Items created since `since` (the catch-up reads them). */
	async since(since: number): Promise<InboxItem[]> {
		const { rows } = await this.#sql.query<ItemRow>(
			"SELECT * FROM inbox_items WHERE created_at > $1 ORDER BY created_at",
			[since],
		);
		return rows.map(toItem);
	}

	// ─── Tasks ────────────────────────────────────────────────────────────────

	async addTask(task: { title: string; ownerBotId?: string; due?: number; source: Task["source"] }): Promise<Task> {
		const { rows } = await this.#sql.query<TaskRow>(
			"INSERT INTO inbox_tasks (id, account_id, title, owner_bot, status, due, source, created_at) VALUES ($1, $2, $3, $4, 'open', $5, $6, $7) RETURNING *",
			[
				`task_${crypto.randomUUID()}`,
				this.#accountId,
				task.title.slice(0, 300),
				task.ownerBotId ?? null,
				task.due ?? null,
				task.source,
				Date.now(),
			],
		);
		return toTask(rows[0]!);
	}

	async tasks(): Promise<Task[]> {
		const { rows } = await this.#sql.query<TaskRow>(
			"SELECT * FROM inbox_tasks ORDER BY status, COALESCE(due, created_at)",
		);
		return rows.map(toTask);
	}

	/** Changes a task's title, status or due date; the task as it now is, or undefined when there is none. */
	async updateTask(
		id: string,
		patch: { title?: string; status?: Task["status"]; due?: number },
	): Promise<Task | undefined> {
		const { rows } = await this.#sql.query<TaskRow>(
			"UPDATE inbox_tasks SET title = COALESCE($2, title), status = COALESCE($3, status), due = COALESCE($4, due) WHERE id = $1 RETURNING *",
			[id, patch.title ?? null, patch.status ?? null, patch.due ?? null],
		);
		return rows[0] ? toTask(rows[0]) : undefined;
	}
}

/** How many open approvals (still answerable), questions and takeover requests of the bot wait on the owner. */
export async function botWaitingCount(sql: Sql, botId: string, now = Date.now()): Promise<number> {
	const { rows } = await sql.query<{ count: string }>(
		`SELECT count(*) AS count FROM inbox_items WHERE bot_id = $1 AND NOT done AND kind IN ${WAITING_KINDS}
		 AND (kind <> 'approval' OR created_at >= $2)`,
		[botId, now - APPROVAL_TTL_MS],
	);
	return Number(rows[0]?.count ?? 0);
}

/** Whether the bot has an open approval (still answerable), question or takeover request: it waits on the owner. */
export async function botWaits(sql: Sql, botId: string, now = Date.now()): Promise<boolean> {
	const { rows } = await sql.query(
		`SELECT 1 FROM inbox_items WHERE bot_id = $1 AND NOT done AND kind IN ${WAITING_KINDS}
		 AND (kind <> 'approval' OR created_at >= $2) LIMIT 1`,
		[botId, now - APPROVAL_TTL_MS],
	);
	return rows.length > 0;
}
