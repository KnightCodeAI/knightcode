// Open work (spec section 6): a short list of things the bot started and has not finished. The bot and the user can
// add, complete or remove items; the open ones are shown to the bot with its memory. Copied from the Worker's
// memory/open-work.ts; its edge changed from the bot object's SQLite to `Sql` in the account's scope.
import type { OpenWorkItem } from "@knightcode/bots-protocol";
import type { Sql } from "@knightcode/bots-ports";

/** One bot's open work. */
export class OpenWork {
	readonly #sql: Sql;
	readonly #accountId: string;
	readonly #botId: string;

	constructor(sql: Sql, accountId: string, botId: string) {
		this.#sql = sql;
		this.#accountId = accountId;
		this.#botId = botId;
	}

	async list(): Promise<OpenWorkItem[]> {
		const { rows } = await this.#sql.query<{ id: string; text: string; done: boolean; created_at: string }>(
			"SELECT id, text, done, created_at FROM open_work WHERE bot_id = $1 ORDER BY created_at, id",
			[this.#botId],
		);
		return rows.map((row) => ({ id: row.id, text: row.text, done: row.done, createdAt: Number(row.created_at) }));
	}

	async add(text: string): Promise<OpenWorkItem> {
		const item = { id: `work_${crypto.randomUUID()}`, text: text.trim(), done: false, createdAt: Date.now() };
		await this.#sql.query(
			"INSERT INTO open_work (id, account_id, bot_id, text, created_at) VALUES ($1, $2, $3, $4, $5)",
			[item.id, this.#accountId, this.#botId, item.text, item.createdAt],
		);
		return item;
	}

	/** Changes an item's text, or marks it done; the item as it is now. */
	async update(id: string, patch: { text?: string; done?: boolean }): Promise<OpenWorkItem | undefined> {
		if (patch.text !== undefined)
			await this.#sql.query("UPDATE open_work SET text = $1 WHERE id = $2 AND bot_id = $3", [
				patch.text,
				id,
				this.#botId,
			]);
		if (patch.done)
			await this.#sql.query("UPDATE open_work SET done = true WHERE id = $1 AND bot_id = $2", [id, this.#botId]);
		return (await this.list()).find((item) => item.id === id);
	}

	async remove(id: string): Promise<void> {
		await this.#sql.query("DELETE FROM open_work WHERE id = $1 AND bot_id = $2", [id, this.#botId]);
	}
}
