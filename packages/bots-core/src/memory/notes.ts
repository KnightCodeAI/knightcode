// A bot's notes (spec section 6): one fact per note with a name, a one-line description and a type, with a full-text
// index. Each write bumps the note's version, so recall can tell a corrected note from the copy already in the prompt.
// Copied from the Worker's memory/notes.ts; its edges changed from the bot object's SQLite and FTS5 to `Sql` in the
// account's scope and Postgres full-text search (the `search` column of `notes`). Keyword scores are ts_rank, higher
// better, where FTS5's bm25 was lower better; search turns either into the best match's share.
// A note waiting for the owner's OK has an item in their inbox until it is kept or deleted.
import type { Note } from "@knightcode/bots-protocol";
import type { Sql } from "@knightcode/bots-ports";
import { SettingsStore } from "../bots/settings.ts";
import { Inbox } from "../inbox/inbox.ts";

export type NoteType = Note["type"];

export interface NoteInput {
	name: string;
	description: string;
	body: string;
	type?: NoteType;
	/** True for facts that do not age (a name, a birthday); search does not weight these by recency. */
	evergreen?: boolean;
	/** Written by a run that outside text started or entered. */
	outside?: boolean;
	/** Waits for the owner's OK before the bot sees it; defaults to `outside` (spec section 24). */
	pending?: boolean;
}

export interface StoredNote extends Note {
	version: number;
	evergreen: boolean;
	createdAt: number;
	pending: boolean;
}

type Row = {
	name: string;
	description: string;
	type: NoteType;
	body: string;
	version: string;
	evergreen: boolean;
	outside: boolean;
	pending: boolean;
	created_at: string;
	updated_at: string;
};

const COLUMNS = "name, description, type, body, version, evergreen, outside, pending, created_at, updated_at";

const toNote = (row: Row): StoredNote => ({
	name: row.name,
	description: row.description,
	type: row.type,
	body: row.body,
	version: Number(row.version),
	evergreen: row.evergreen,
	outside: row.outside,
	pending: row.pending,
	shared: false,
	createdAt: Number(row.created_at),
	updatedAt: Number(row.updated_at),
});

/** One line, so a description can never smuggle extra index lines in. */
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** The words of a query as a tsquery matching any of them (letters and digits only, so nothing needs escaping). */
export function anyWord(query: string): string | undefined {
	const words = query.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [];
	return words.length > 0 ? [...new Set(words)].join(" | ") : undefined;
}

/** The inbox entry of a note waiting for the owner (the Worker's `#pendingNoteEntry`). */
const pendingNoteEntry = (botId: string, name: string) => `note:${botId}:${name}`;

/** One bot's notes. */
export class NotesStore {
	readonly #sql: Sql;
	readonly #accountId: string;
	readonly #botId: string;

	constructor(sql: Sql, accountId: string, botId: string) {
		this.#sql = sql;
		this.#accountId = accountId;
		this.#botId = botId;
	}

	/**
	 * Creates or replaces the note named `note.name`; `at` sets its time (imports, tests). Versions come from one counter
	 * for the whole bot, so a note deleted and written again never reuses a version still in a prompt.
	 */
	async write(note: NoteInput, at = Date.now()): Promise<StoredNote> {
		const name = oneLine(note.name);
		if (!name) throw new Error("a note needs a name");
		const pending = note.pending ?? note.outside ?? false;
		const { rows } = await this.#sql.query<{ version: string }>(
			"INSERT INTO notes_state (bot_id, account_id, version) VALUES ($1, $2, 1) ON CONFLICT (bot_id) DO UPDATE SET version = notes_state.version + 1 RETURNING version",
			[this.#botId, this.#accountId],
		);
		const stored = await this.#sql.query<Row>(
			`INSERT INTO notes (account_id, bot_id, name, description, type, body, version, evergreen, outside, pending, created_at, updated_at)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)
			 ON CONFLICT (bot_id, name) DO UPDATE SET description = excluded.description, type = excluded.type, body = excluded.body,
			   version = excluded.version, evergreen = excluded.evergreen, outside = excluded.outside, pending = excluded.pending,
			   updated_at = excluded.updated_at
			 RETURNING ${COLUMNS}`,
			[
				this.#accountId,
				this.#botId,
				name,
				oneLine(note.description),
				note.type ?? "fact",
				note.body,
				Number(rows[0]!.version),
				note.evergreen === true,
				note.outside === true,
				pending,
				at,
			],
		);
		if (pending) await this.#waiting(name, oneLine(note.description));
		return toNote(stored.rows[0]!);
	}

	/** A note written after outside text waits for the owner: their inbox says so, once while it waits. */
	async #waiting(name: string, description: string): Promise<void> {
		const entryId = pendingNoteEntry(this.#botId, name);
		const { rows } = await this.#sql.query("SELECT 1 FROM inbox_items WHERE entry_id = $1 AND NOT done", [entryId]);
		if (rows.length > 0) return;
		const bot = (await new SettingsStore(this.#sql, this.#accountId, this.#botId).read()).name;
		await new Inbox(this.#sql, this.#accountId).add({
			kind: "review",
			botId: this.#botId,
			title: `${bot} wants to remember: ${description}`.slice(0, 200),
			detail:
				"It was written after reading outside text, so the bot does not use it until you keep it. Keep or delete it in the bot's Memory.",
			entryId,
		});
	}

	/** The owner kept a waiting note: the bot sees it from now on. */
	async approve(name: string): Promise<StoredNote | undefined> {
		const { rows } = await this.#sql.query<Row>(
			`UPDATE notes SET pending = false WHERE bot_id = $1 AND name = $2 RETURNING ${COLUMNS}`,
			[this.#botId, name],
		);
		// Kept, the note no longer waits: its inbox item is done.
		await new Inbox(this.#sql, this.#accountId).resolveEntry(pendingNoteEntry(this.#botId, name));
		return rows[0] && toNote(rows[0]);
	}

	/** The notes the bot sees: all but those waiting for the owner's OK, newest first. */
	async active(): Promise<StoredNote[]> {
		const { rows } = await this.#sql.query<Row>(
			`SELECT ${COLUMNS} FROM notes WHERE bot_id = $1 AND NOT pending ORDER BY updated_at DESC`,
			[this.#botId],
		);
		return rows.map(toNote);
	}

	async get(name: string): Promise<StoredNote | undefined> {
		const { rows } = await this.#sql.query<Row>(`SELECT ${COLUMNS} FROM notes WHERE bot_id = $1 AND name = $2`, [
			this.#botId,
			name,
		]);
		return rows[0] && toNote(rows[0]);
	}

	async list(): Promise<StoredNote[]> {
		const { rows } = await this.#sql.query<Row>(
			`SELECT ${COLUMNS} FROM notes WHERE bot_id = $1 ORDER BY updated_at DESC`,
			[this.#botId],
		);
		return rows.map(toNote);
	}

	/** Deletes a note with its stored embedding; whether it waited for the owner. */
	async delete(name: string): Promise<{ wasPending: boolean } | undefined> {
		const { rows } = await this.#sql.query<{ pending: boolean }>(
			"DELETE FROM notes WHERE bot_id = $1 AND name = $2 RETURNING pending",
			[this.#botId, name],
		);
		await this.#sql.query("DELETE FROM note_vectors WHERE bot_id = $1 AND name = $2", [this.#botId, name]);
		if (rows[0]?.pending) await new Inbox(this.#sql, this.#accountId).resolveEntry(pendingNoteEntry(this.#botId, name));
		return rows[0] && { wasPending: rows[0].pending };
	}

	/** The index the bot always sees: one line per note, name and description, never the content. */
	async indexText(): Promise<string> {
		return (await this.active()).map((note) => `- ${note.name}: ${note.description}`).join("\n");
	}

	/** Full-text matches for `query`'s words among the notes the bot sees, best first, with their score (higher is better). */
	async keywordMatches(query: string, limit: number): Promise<{ name: string; rank: number }[]> {
		const words = anyWord(query);
		if (!words) return [];
		const { rows } = await this.#sql.query<{ name: string; rank: number }>(
			"SELECT name, ts_rank(search, to_tsquery('simple', $2)) AS rank FROM notes WHERE bot_id = $1 AND NOT pending AND search @@ to_tsquery('simple', $2) ORDER BY rank DESC LIMIT $3",
			[this.#botId, words, limit],
		);
		return rows.map((row) => ({ name: row.name, rank: Number(row.rank) }));
	}

	/** The stored embedding of a note's current version under `model`, if any. */
	async vector(name: string, version: number, model: string): Promise<number[] | undefined> {
		const { rows } = await this.#sql.query<{ vector: string }>(
			"SELECT vector FROM note_vectors WHERE bot_id = $1 AND name = $2 AND version = $3 AND model = $4",
			[this.#botId, name, version, model],
		);
		return rows[0] ? (JSON.parse(rows[0].vector) as number[]) : undefined;
	}

	async setVector(name: string, version: number, model: string, vector: number[]): Promise<void> {
		await this.#sql.query(
			"INSERT INTO note_vectors (account_id, bot_id, name, version, model, vector) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (bot_id, name) DO UPDATE SET version = excluded.version, model = excluded.model, vector = excluded.vector",
			[this.#accountId, this.#botId, name, version, model, JSON.stringify(vector)],
		);
	}
}
