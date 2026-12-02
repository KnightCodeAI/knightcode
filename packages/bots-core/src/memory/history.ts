// search_history and read_history (spec section 6): old messages stay reachable after they leave the prompt. Results
// are bounded excerpts with stable references ("<botId>:<entryId>"), newest first so later corrections come before what
// they corrected. Every read checks that the reference is this bot's own message: a model-supplied id is not
// authorization. Secrets in old messages are redacted before indexing and in every excerpt. Copied from the Worker's
// memory/history-tools.ts; its edges changed from the bot object's SQLite and FTS5 to `Database` in the account's scope
// and Postgres full-text search (`history_search`).
import type { Conversation, EntryId, EntryRecord } from "@knightcode/durable";
import { AssistantEntry, defineTool, UserEntry } from "@knightcode/durable";
import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import { num, obj, opt, str } from "@knightcode/schema";
import type { Database } from "@knightcode/bots-ports";
import { ROUTINE_RUN_ENTRY } from "../threads/routine-runs.ts";
import { anyWord } from "./notes.ts";
import { redactSecrets } from "./redact.ts";

const context = BACKGROUND_CONTEXT;
const SEARCH_LIMIT = 10;
const EXCERPT = 300;
const READ_AROUND = 10;
const READ_MAX_CHARS = 2_000;
const PAGE = 500;

export interface HistoryHit {
	ref: string;
	role: "user" | "assistant";
	at: number;
	excerpt: string;
}

export class NotFound extends Error {
	constructor() {
		super("not found");
		this.name = "NotFound";
	}
}

type Message = { role?: string; content?: unknown; timestamp?: number };

function messageText(entry: EntryRecord): { role: "user" | "assistant"; text: string; at: number } | undefined {
	// A routine run's input is a user message to the model, placed as its own kind.
	const fromUser = entry.kind === UserEntry.kind || entry.kind === ROUTINE_RUN_ENTRY;
	if (!fromUser && entry.kind !== AssistantEntry.kind) return undefined;
	const message = entry.model?.[0] as Message | undefined;
	if (!message) return undefined;
	const text =
		typeof message.content === "string"
			? message.content
			: Array.isArray(message.content)
				? message.content
						.filter((block): block is { type: "text"; text: string } => block?.type === "text")
						.map((block) => block.text)
						.join("")
				: "";
	// Secrets never reach the index or an excerpt (spec section 13).
	return {
		role: fromUser ? "user" : "assistant",
		text: redactSecrets(text),
		at: message.timestamp ?? 0,
	};
}

function excerpt(text: string, words: string[]): string {
	if (text.length <= EXCERPT) return text;
	const lower = text.toLowerCase();
	const at = Math.max(
		0,
		Math.min(...words.map((word) => lower.indexOf(word)).filter((index) => index >= 0), text.length),
	);
	const start = Math.max(0, Math.min(at - EXCERPT / 3, text.length - EXCERPT));
	return `${start > 0 ? "…" : ""}${text.slice(start, start + EXCERPT)}${start + EXCERPT < text.length ? "…" : ""}`;
}

/** A keyword index over one bot's messages, filled lazily from the transcript. */
export class HistoryIndex {
	readonly #database: Database;
	readonly #accountId: string;
	readonly #botId: string;
	readonly #conversation: () => Promise<Conversation>;

	constructor(database: Database, accountId: string, botId: string, conversation: () => Promise<Conversation>) {
		this.#database = database;
		this.#accountId = accountId;
		this.#botId = botId;
		this.#conversation = conversation;
	}

	/** Indexes messages committed since the last call. */
	async sync(): Promise<void> {
		const root = await this.#conversation();
		const state = await this.#database.account(this.#accountId, (sql) =>
			sql.query<{ indexed: string }>("SELECT indexed FROM history_search_state WHERE bot_id = $1", [this.#botId]),
		);
		let last = state.rows[0] ? Number(state.rows[0].indexed) : -1;
		for (;;) {
			const page = await root.entries(
				{ minEntryId: (last + 1) as EntryId, order: "ascending" },
				PAGE,
				undefined,
				context,
			);
			if (page.items.length === 0) return;
			last = await this.#database.account(this.#accountId, async (sql) => {
				let newest = last;
				for (const entry of page.items) {
					const message = messageText(entry);
					if (message?.text)
						await sql.query(
							"INSERT INTO history_search (account_id, bot_id, entry, role, at, text) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING",
							[this.#accountId, this.#botId, Number(entry.id), message.role, message.at, message.text],
						);
					newest = Number(entry.id);
				}
				await sql.query(
					"INSERT INTO history_search_state (bot_id, account_id, indexed) VALUES ($1, $2, $3) ON CONFLICT (bot_id) DO UPDATE SET indexed = excluded.indexed",
					[this.#botId, this.#accountId, newest],
				);
				return newest;
			});
			if (page.items.length < PAGE) return;
		}
	}

	async search(args: {
		query: string;
		from?: number;
		to?: number;
		cursor?: string;
	}): Promise<{ hits: HistoryHit[]; next?: string }> {
		await this.sync();
		const words = args.query.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [];
		const query = anyWord(args.query);
		if (!query) return { hits: [] };
		const offset = Math.max(0, Number(args.cursor ?? 0) || 0);
		const { rows } = await this.#database.account(this.#accountId, (sql) =>
			sql.query<{ entry: string; role: "user" | "assistant"; at: string; text: string }>(
				`SELECT entry, role, at, text FROM history_search WHERE bot_id = $1 AND search @@ to_tsquery('simple', $2) AND at >= $3 AND at <= $4
				 ORDER BY entry DESC LIMIT $5 OFFSET $6`,
				[this.#botId, query, args.from ?? 0, args.to ?? Number.MAX_SAFE_INTEGER, SEARCH_LIMIT + 1, offset],
			),
		);
		const hits = rows.slice(0, SEARCH_LIMIT).map((row) => ({
			ref: `${this.#botId}:${row.entry}`,
			role: row.role,
			at: Number(row.at),
			excerpt: excerpt(row.text, words),
		}));
		return rows.length > SEARCH_LIMIT ? { hits, next: String(offset + SEARCH_LIMIT) } : { hits };
	}

	/** The message `ref` names and up to 10 on either side, each bounded; "not found" for anything not this bot's. */
	async read(args: {
		ref: string;
		before?: number;
		after?: number;
	}): Promise<{ messages: (HistoryHit & { text: string })[] }> {
		const match = /^(.+):(\d+)$/.exec(args.ref);
		if (!match || match[1] !== this.#botId) throw new NotFound();
		const id = Number(match[2]);
		const root = await this.#conversation();
		const target = await root.entries({ minEntryId: id as EntryId, maxEntryId: id as EntryId }, 1, undefined, context);
		if (!target.items[0] || !messageText(target.items[0])) throw new NotFound();
		const take = (n: number | undefined) => Math.min(Math.max(0, n ?? 3), READ_AROUND);
		const before = (await root.entries({ maxEntryId: (id - 1) as EntryId }, take(args.before) * 3, undefined, context))
			.items;
		const after = (
			await root.entries(
				{ minEntryId: (id + 1) as EntryId, order: "ascending" },
				take(args.after) * 3,
				undefined,
				context,
			)
		).items;
		const messages = [...[...before].reverse(), target.items[0], ...after]
			.map((entry) => ({ entry, message: messageText(entry) }))
			.filter(
				(item): item is { entry: EntryRecord; message: NonNullable<ReturnType<typeof messageText>> } =>
					!!item.message?.text,
			);
		const index = messages.findIndex((item) => Number(item.entry.id) === id);
		return {
			messages: messages
				.slice(Math.max(0, index - take(args.before)), index + take(args.after) + 1)
				.map(({ entry, message }) => ({
					ref: `${this.#botId}:${Number(entry.id)}`,
					role: message.role,
					at: message.at,
					excerpt: message.text.slice(0, EXCERPT),
					text: message.text.slice(0, READ_MAX_CHARS),
				})),
		};
	}
}

const asOutput = (value: unknown) => ({ output: [{ type: "text" as const, text: JSON.stringify(value) }] });

/** The two history tools over `history`. */
export function historyTools(history: HistoryIndex) {
	return [
		defineTool({
			name: "search_history",
			description:
				"Search older messages by keyword; newest first (later corrections first). Check before claiming to remember.",
			parameters: obj({
				query: str(),
				from: opt(num({ description: "Earliest time, epoch milliseconds" })),
				to: opt(num({ description: "Latest time, epoch milliseconds" })),
				cursor: opt(str()),
			}),
			execute: async (args) => asOutput(await history.search(args)),
		}),
		defineTool({
			name: "read_history",
			description: "Read a search_history ref with the messages around it.",
			// Loaded through tool_search once a search found something: it costs nothing until then.
			deferred: true,
			parameters: obj({
				ref: str(),
				before: opt(num({ description: "Messages before it, at most 10" })),
				after: opt(num({ description: "Messages after it, at most 10" })),
				cursor: opt(str()),
			}),
			execute: async (args) => {
				try {
					return asOutput(await history.read(args));
				} catch (error) {
					if (error instanceof NotFound)
						return { output: [{ type: "text" as const, text: "not found" }], isError: true };
					throw error;
				}
			},
		}),
	];
}
