// A bot's notes (spec section 6): one fact per note with a name, a one-line description and a type, with a full-text
// index. Each write bumps the note's version, so recall can tell a corrected note from the copy already in the prompt.
// Copied from the Worker's memory/notes.ts; its edges changed from the bot object's SQLite and FTS5 to `Sql` in the
// account's scope and Postgres full-text search (the `search` column of `notes`). Keyword scores are ts_rank, higher
// better, where FTS5's bm25 was lower better; search turns either into the best match's share.
// A note waiting for the owner's OK has an item in their inbox until it is kept or deleted.
// A note can end on a date (its last day), after which the bot no longer sees it. A note the bot forgets, or that the
// daily consolidation merges, finds contradicted or finds ended, is let go: kept out of the bot's sight for 30 days,
// so the owner can bring it back, then deleted. Secrets never reach a note.
import type { Note, NoteLetGo } from "@knightcode/bots-protocol";
import type { Sql } from "@knightcode/bots-ports";
import { SettingsStore } from "../bots/settings.ts";
import { Inbox } from "../inbox/inbox.ts";
import { redactSecrets } from "./redact.ts";

/** Why a note was let go. */
export type LetGoReason = NoteLetGo["reason"];

/** How long a let-go note waits for the owner to bring it back. */
export const LET_GO_KEPT_MS = 30 * 86_400_000;

/** A note's last day, as YYYY-MM-DD, or undefined when `value` is not one. */
export function noteEndDate(value: string | undefined): string | undefined {
	const day = value?.trim();
	return day && /^\d{4}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(Date.parse(`${day}T00:00:00Z`)) ? day : undefined;
}

/** The day that has begun everywhere last: a note ending on it has ended only once it is over for every owner. */
export function lastDayEverywhere(now = Date.now()): string {
	return new Date(now - 12 * 3_600_000).toISOString().slice(0, 10);
}

/** The notes the bot sees: not waiting for the owner, not let go, not past their last day (`$today`). */
const VISIBLE = "NOT pending AND archived_at IS NULL AND (ends_on IS NULL OR ends_on >= $today)";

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
	/** Its last day (YYYY-MM-DD): after it the bot no longer sees the note. */
	endsOn?: string;
	/** The owner's own words it rests on, already checked against what they wrote. */
	quote?: string;
	/** The site it is about (a host, see siteOf): the bot gets it back when it opens that site. */
	site?: string;
}

export interface StoredNote extends Note {
	version: number;
	evergreen: boolean;
	createdAt: number;
	pending: boolean;
	endsOn?: string;
	/** Let go: out of the bot's sight until the owner brings it back. */
	letGo?: NoteLetGo;
	quote?: string;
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
	ends_on: string | null;
	archived_at: string | null;
	archived_reason: LetGoReason | null;
	quote: string | null;
	site: string | null;
	created_at: string;
	updated_at: string;
};

const COLUMNS =
	"name, description, type, body, version, evergreen, outside, pending, ends_on, archived_at, archived_reason, quote, site, created_at, updated_at";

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
	...(row.ends_on ? { endsOn: row.ends_on } : {}),
	...(row.archived_at ? { letGo: { at: Number(row.archived_at), reason: row.archived_reason ?? "forgotten" } } : {}),
	...(row.quote ? { quote: row.quote } : {}),
	...(row.site ? { site: row.site } : {}),
	createdAt: Number(row.created_at),
	updatedAt: Number(row.updated_at),
});

/** The most notes about one site that come back when the bot opens it. */
export const SITE_NOTES_SHOWN = 5;

/** A site as notes keep it: the host of a URL or a bare host, lowercase, without "www.". */
export function siteOf(value: string): string | undefined {
	const trimmed = value.trim().toLowerCase();
	if (!trimmed) return undefined;
	try {
		const host = new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`).hostname;
		return /^[a-z0-9.-]+\.[a-z0-9-]+$|^localhost$/.test(host) ? host.replace(/^www\./, "") : undefined;
	} catch {
		return undefined;
	}
}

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
		// Secrets never reach a note: a pasted key, password or card number is cut out whatever wrote it.
		const name = oneLine(redactSecrets(note.name));
		if (!name) throw new Error("a note needs a name");
		const pending = note.pending ?? note.outside ?? false;
		const { rows } = await this.#sql.query<{ version: string }>(
			"INSERT INTO notes_state (bot_id, account_id, version) VALUES ($1, $2, 1) ON CONFLICT (bot_id) DO UPDATE SET version = notes_state.version + 1 RETURNING version",
			[this.#botId, this.#accountId],
		);
		const stored = await this.#sql.query<Row>(
			`INSERT INTO notes (account_id, bot_id, name, description, type, body, version, evergreen, outside, pending, ends_on, quote, site, created_at, updated_at)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $12, $13, $14, $11, $11)
			 ON CONFLICT (bot_id, name) DO UPDATE SET description = excluded.description, type = excluded.type, body = excluded.body,
			   version = excluded.version, evergreen = excluded.evergreen, outside = excluded.outside, pending = excluded.pending,
			   ends_on = excluded.ends_on, quote = excluded.quote, site = COALESCE(excluded.site, notes.site),
			   archived_at = NULL, archived_reason = NULL, updated_at = excluded.updated_at
			 RETURNING ${COLUMNS}`,
			[
				this.#accountId,
				this.#botId,
				name,
				oneLine(redactSecrets(note.description)),
				note.type ?? "fact",
				redactSecrets(note.body),
				Number(rows[0]!.version),
				note.evergreen === true,
				note.outside === true,
				pending,
				at,
				noteEndDate(note.endsOn) ?? null,
				note.quote ? redactSecrets(note.quote).slice(0, 400) : null,
				(note.site && siteOf(note.site)) ?? null,
			],
		);
		if (pending) await this.#waiting(name, oneLine(redactSecrets(note.description)));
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

	/** The notes the bot sees about `site` (a URL or host, its own and the host under www.), newest first. */
	async forSite(site: string, now = Date.now()): Promise<StoredNote[]> {
		const host = siteOf(site);
		if (!host) return [];
		const { rows } = await this.#sql.query<Row>(
			`SELECT ${COLUMNS} FROM notes WHERE bot_id = $1 AND site = $3 AND ${VISIBLE.replace("$today", "$2")}
			 ORDER BY updated_at DESC LIMIT ${SITE_NOTES_SHOWN}`,
			[this.#botId, lastDayEverywhere(now), host],
		);
		return rows.map(toNote);
	}

	/** The notes the bot sees (not waiting for the owner, let go or ended), newest first. */
	async active(now = Date.now()): Promise<StoredNote[]> {
		const { rows } = await this.#sql.query<Row>(
			`SELECT ${COLUMNS} FROM notes WHERE bot_id = $1 AND ${VISIBLE.replace("$today", "$2")} ORDER BY updated_at DESC`,
			[this.#botId, lastDayEverywhere(now)],
		);
		return rows.map(toNote);
	}

	/**
	 * Lets a note go: the bot no longer sees it, and the owner can bring it back for 30 days. Whether there was such a
	 * note still in use.
	 */
	async letGo(name: string, reason: LetGoReason, at = Date.now()): Promise<boolean> {
		const { rows } = await this.#sql.query<{ pending: boolean }>(
			"UPDATE notes SET archived_at = $3, archived_reason = $4 WHERE bot_id = $1 AND name = $2 AND archived_at IS NULL RETURNING pending",
			[this.#botId, name, at, reason],
		);
		if (rows[0]?.pending) await new Inbox(this.#sql, this.#accountId).resolveEntry(pendingNoteEntry(this.#botId, name));
		return rows.length > 0;
	}

	/** The owner brings a let-go or ended note back: the bot sees it again, without its end date. */
	async bringBack(name: string): Promise<StoredNote | undefined> {
		const { rows } = await this.#sql.query<Row>(
			`UPDATE notes SET archived_at = NULL, archived_reason = NULL, ends_on = NULL, pending = false WHERE bot_id = $1 AND name = $2 RETURNING ${COLUMNS}`,
			[this.#botId, name],
		);
		return rows[0] && toNote(rows[0]);
	}

	/** Lets go every note past its last day; their names. */
	async letGoEnded(now = Date.now()): Promise<string[]> {
		const { rows } = await this.#sql.query<{ name: string }>(
			"UPDATE notes SET archived_at = $2, archived_reason = 'ended' WHERE bot_id = $1 AND archived_at IS NULL AND ends_on < $3 RETURNING name",
			[this.#botId, now, lastDayEverywhere(now)],
		);
		return rows.map((row) => row.name);
	}

	/** Deletes the notes let go more than 30 days ago; how many. */
	async purgeLetGo(now = Date.now()): Promise<number> {
		const { rows } = await this.#sql.query<{ name: string }>(
			"DELETE FROM notes WHERE bot_id = $1 AND archived_at < $2 RETURNING name",
			[this.#botId, now - LET_GO_KEPT_MS],
		);
		for (const row of rows)
			await this.#sql.query("DELETE FROM note_vectors WHERE bot_id = $1 AND name = $2", [this.#botId, row.name]);
		return rows.length;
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

	/** The index the bot always sees: one line per note, name and description (and its last day), never the content. */
	async indexText(): Promise<string> {
		return (await this.active())
			.map((note) => `- ${note.name}: ${note.description}${note.endsOn ? ` (until ${note.endsOn})` : ""}`)
			.join("\n");
	}

	/** Full-text matches for `query`'s words among the notes the bot sees, best first, with their score (higher is better). */
	async keywordMatches(query: string, limit: number): Promise<{ name: string; rank: number }[]> {
		const words = anyWord(query);
		if (!words) return [];
		const { rows } = await this.#sql.query<{ name: string; rank: number }>(
			`SELECT name, ts_rank(search, to_tsquery('simple', $2)) AS rank FROM notes WHERE bot_id = $1 AND ${VISIBLE.replace("$today", "$4")} AND search @@ to_tsquery('simple', $2) ORDER BY rank DESC LIMIT $3`,
			[this.#botId, words, limit, lastDayEverywhere()],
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
