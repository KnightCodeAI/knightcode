// The bot's memory tools (spec section 6): save_note, forget_note and open_work. A note written while outside text is
// in play waits for the owner to keep it. Copied from the Worker's tools/catalog.ts (memoryTools); its edges changed
// from the bot object's stores to `Database` in the account's scope.
import type { Database } from "@knightcode/bots-ports";
import { defineTool, type ToolRegistration } from "@knightcode/durable";
import { lit, num, obj, opt, str, union } from "@knightcode/schema";
import { NotesStore } from "./notes.ts";
import { OpenWork } from "./open-work.ts";

/** What the memory tools run on, and whether outside text started or entered the run going now. */
export interface MemoryToolContext {
	database: Database;
	accountId: string;
	botId: string;
	outside(): Promise<boolean>;
}

const text = (value: string, isError = false) => ({
	output: [{ type: "text" as const, text: value }],
	...(isError ? { isError } : {}),
});

/** save_note, forget_note and open_work for one bot. */
export function memoryTools(context: MemoryToolContext): ToolRegistration[] {
	const { database, accountId, botId } = context;
	const notes = <T>(work: (store: NotesStore) => Promise<T>) =>
		database.account(accountId, (sql) => work(new NotesStore(sql, accountId, botId)));
	const work = <T>(run: (store: OpenWork) => Promise<T>) =>
		database.account(accountId, (sql) => run(new OpenWork(sql, accountId, botId)));
	return [
		defineTool({
			name: "save_note",
			description: "Remember one fact for later chats. Reuse a name to correct a note.",
			parameters: obj({
				name: str({ description: "short-kebab-name" }),
				description: str({ description: "one line" }),
				body: str(),
				type: opt(union([lit("fact"), lit("preference"), lit("decision"), lit("reference")])),
			}),
			// A note written while outside text is in play waits for the owner to keep it (and is labelled when shared).
			execute: async (args) => {
				const outside = await context.outside();
				const note = await notes((store) => store.write({ ...args, outside }));
				return text(
					note.pending
						? `Saved ${note.name}, but you read outside text in this run, so it waits for the owner to keep it before you can use it. Mention it to them.`
						: `Saved ${note.name}.`,
				);
			},
		}) as ToolRegistration,
		defineTool({
			name: "forget_note",
			description:
				"Forget a note for good, when it is wrong or the owner asks you to forget something. Name it as the notes list does.",
			deferred: true,
			parameters: obj({ name: str() }),
			execute: async (args) => {
				const forgotten = await notes((store) => store.delete(args.name.trim()));
				return forgotten ? text(`Forgot ${args.name.trim()}.`) : text(`No note called ${args.name}.`, true);
			},
		}) as ToolRegistration,
		defineTool({
			name: "open_work",
			description:
				"Your task list for work that takes several steps or runs: open items stay in front of you every turn until done, and the owner sees them. list; add (text); done or remove (item, its number in the list).",
			deferred: true,
			parameters: obj({
				action: union([lit("list"), lit("add"), lit("done"), lit("remove")]),
				text: opt(str()),
				item: opt(num({ description: "The item's number, as list shows it" })),
			}),
			execute: async (args) => {
				const open = async () => (await work((store) => store.list())).filter((entry) => !entry.done);
				const listed = async () => {
					const items = await open();
					return items.length ? items.map((entry, index) => `${index + 1}. ${entry.text}`).join("\n") : "Nothing open.";
				};
				if (args.action === "list") return text(await listed());
				if (args.action === "add") {
					const value = args.text?.trim();
					if (!value) return text("Say what the item is.", true);
					if ((await open()).length >= 30)
						return text("Your list has 30 open items; finish or remove some first.", true);
					await work((store) => store.add(value.slice(0, 300)));
					return text(`Added.\n${await listed()}`);
				}
				const target = args.item === undefined ? undefined : (await open())[Math.floor(args.item) - 1];
				if (!target) return text(`No item ${args.item ?? ""}.\n${await listed()}`, true);
				if (args.action === "done") await work((store) => store.update(target.id, { done: true }));
				else await work((store) => store.remove(target.id));
				return text(`${args.action === "done" ? "Done" : "Removed"}: ${target.text}\n${await listed()}`);
			},
		}) as ToolRegistration,
	];
}
