// The memory routes (spec section 6): a bot's notes (kept, waiting for the owner, or past the index and found only by
// search), keeping and forgetting them, sharing them with every bot of the account, and the bot's open work. Copied
// from the Worker's api/threads.ts (listNotes to deleteOpenWork) and the BotObject and account methods behind them;
// their edges changed to bots-core's memory in the account's scope.
import { SHARED_MEMORY, emptyShared, type SharedMemory } from "@knightcode/bots-adapters";
import { readDoc, updateDoc } from "@knightcode/bots-core/account";
import type { Principal } from "@knightcode/bots-core/auth";
import { BotError, ownedBot } from "@knightcode/bots-core/bots";
import { INDEX_MAX_LINES, lastDayEverywhere, NotesStore, OpenWork } from "@knightcode/bots-core/memory";
import type { Sql } from "@knightcode/bots-ports";
import type { Note } from "@knightcode/bots-protocol";
import type { Handlers, RouteDependencies } from "./routes.ts";
import { HttpError } from "./routes.ts";

const notFound = (what: string) => new HttpError(404, "not_found", `no ${what}`);

/** `work` with the bot's notes and open work, for a bot the principal's account owns. */
const inBot = <T>(deps: RouteDependencies, principal: Principal, botId: string, work: (notes: NotesStore, openWork: OpenWork, sql: Sql) => Promise<T>): Promise<T> =>
	deps.database.account(principal.accountId, async (sql) => {
		try {
			const owned = await ownedBot(sql, botId);
			return await work(new NotesStore(sql, principal.accountId, owned), new OpenWork(sql, principal.accountId, owned), sql);
		} catch (error) {
			if (error instanceof BotError) throw new HttpError(error.status, error.code, error.message);
			throw error;
		}
	});

/** The bot's notes as the owner sees them: the index holds the newest kept notes; older ones only search finds. */
async function clientNotes(notes: NotesStore): Promise<Note[]> {
	const indexed = new Set((await notes.active()).slice(0, INDEX_MAX_LINES).map((note) => note.name));
	return (await notes.list()).map((note) => ({
		name: note.name,
		description: note.description,
		type: note.type,
		body: note.body,
		updatedAt: note.updatedAt,
		shared: false,
		outside: note.outside ?? false,
		...(note.endsOn ? { endsOn: note.endsOn } : {}),
		...(note.quote ? { quote: note.quote } : {}),
		...(note.site ? { site: note.site } : {}),
		// A note past its last day is let go as ended, even before the daily pass marks it.
		...(note.letGo
			? { letGo: note.letGo }
			: note.endsOn && note.endsOn < lastDayEverywhere()
				? { letGo: { at: Date.parse(`${note.endsOn}T23:59:59Z`), reason: "ended" as const } }
				: note.pending
					? { pending: true }
					: !indexed.has(note.name)
						? { searchOnly: true }
						: {}),
	}));
}

export const MEMORY_HANDLERS: Handlers = {
	listNotes: async (deps, principal, { botId }) => ({ notes: await inBot(deps, principal, botId, (notes) => clientNotes(notes)) }),
	getNote: async (deps, principal, { botId, name }) => {
		const note = (await inBot(deps, principal, botId, (notes) => clientNotes(notes))).find((candidate) => candidate.name === name);
		if (!note) throw notFound(`note ${name}`);
		return note;
	},
	deleteNote: async (deps, principal, { botId, name }) => {
		await inBot(deps, principal, botId, (notes) => notes.delete(name));
		return { ok: true };
	},
	/** The owner brings back a note the bot let go, or one past its last day. */
	bringBackNote: async (deps, principal, { botId, name }) => {
		if (!(await inBot(deps, principal, botId, (notes) => notes.bringBack(name)))) throw notFound(`note ${name}`);
		return { ok: true };
	},
	/** The owner keeps a note written after outside text. */
	approveNote: async (deps, principal, { botId, name }) => {
		if (!(await inBot(deps, principal, botId, (notes) => notes.approve(name)))) throw notFound(`note ${name}`);
		return { ok: true };
	},
	/** Moves notes to shared memory; ones that look private, or that outside text wrote, stay with the bot. */
	shareNotes: async (deps, principal, { botId, names }) =>
		inBot(deps, principal, botId, async (notes, _work, sql) => {
			const all = (await clientNotes(notes)).filter((note) => names.includes(note.name) && !note.letGo);
			const keep = all.filter((note) => note.outside || /password|salary|address|phone|health/i.test(note.body));
			const move = all.filter((note) => !keep.includes(note));
			for (const note of move) await notes.delete(note.name);
			await updateDoc(sql, principal.accountId, SHARED_MEMORY, emptyShared, (shared: SharedMemory) => {
				const moved = new Set(move.map((note) => note.name));
				shared.notes = [...shared.notes.filter((note) => !moved.has(note.name)), ...move.map((note) => ({ ...note, shared: true }))];
			});
			return { shared: move.length, keptPrivate: keep.length };
		}),
	getSharedMemory: async (deps, principal) => deps.database.account(principal.accountId, (sql) => readDoc(sql, principal.accountId, SHARED_MEMORY, emptyShared)),
	listOpenWork: async (deps, principal, { botId }) => ({ items: await inBot(deps, principal, botId, (_notes, work) => work.list()) }),
	addOpenWork: async (deps, principal, { botId, text }) => inBot(deps, principal, botId, (_notes, work) => work.add(text)),
	updateOpenWork: async (deps, principal, { botId, id, text, done }) => {
		const item = await inBot(deps, principal, botId, (_notes, work) =>
			work.update(id, { ...(text !== undefined ? { text } : {}), ...(done !== undefined ? { done } : {}) }),
		);
		if (!item) throw notFound(`open work item ${id}`);
		return item;
	},
	deleteOpenWork: async (deps, principal, { botId, id }) => {
		await inBot(deps, principal, botId, (_notes, work) => work.remove(id));
		return { ok: true };
	},
};
