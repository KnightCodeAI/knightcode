// One bot's recall before an input (spec section 6): the notes relevant to the new message that the prompt does not
// already hold join the transcript ahead of it, once per request. Copied from the Worker's memory/memory.ts
// (BotMemory.recall); its edges changed from the bot object to `Database` and the bot's conversation, which the
// process holding the bot passes in. Meaning-based search waits for an embedding setting, as on the Worker.
import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import type { Database } from "@knightcode/bots-ports";
import type { Conversation } from "@knightcode/durable";
import { NotesStore } from "./notes.ts";
import { type Helper, notesInPrompt, RECALL_ENTRY, type RecallData, renderRecalled, selectRecall } from "./recall.ts";
import { type Embedder, searchNotes } from "./search.ts";

const context = BACKGROUND_CONTEXT;
/** How many search hits recall weighs before choosing. */
const CANDIDATES = 20;

/**
 * Picks the notes relevant to `message` that the prompt does not already hold, and writes them into the transcript
 * ahead of the message (once per `requestId`). Returns their names.
 */
export async function recallNotes(input: {
	database: Database;
	accountId: string;
	botId: string;
	root: Conversation;
	message: string;
	requestId: string;
	helper?: Helper;
	embedder?: Embedder;
}): Promise<string[]> {
	const { database, accountId, botId, root } = input;
	const inBot = <T>(work: (store: NotesStore) => Promise<T>) =>
		database.account(accountId, (sql) => work(new NotesStore(sql, accountId, botId)));
	const candidates = await inBot((store) =>
		searchNotes(store, input.message, { limit: CANDIDATES, ...(input.embedder ? { embedder: input.embedder } : {}) }),
	);
	if (candidates.length === 0) return [];
	const inPrompt = notesInPrompt(await root.context(context));
	const names = await selectRecall({
		message: input.message,
		candidates,
		inPrompt,
		...(input.helper ? { helper: input.helper } : {}),
	});
	const notes = (await inBot((store) => Promise.all(names.map((name) => store.get(name))))).filter(
		(note) => note !== undefined,
	);
	if (notes.length === 0) return [];
	const data: RecallData = { notes: notes.map((note) => ({ name: note.name, version: note.version })) };
	await root.submit(
		{
			type: "write",
			requestId: `recall:${input.requestId}`,
			entry: {
				kind: RECALL_ENTRY,
				model: [{ role: "user", content: renderRecalled(notes), timestamp: Date.now() }],
				data,
			},
		},
		context,
	);
	return notes.map((note) => note.name);
}
