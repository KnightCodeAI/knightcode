// The bot's memory tools (spec section 6): save_note, site_note, forget_note and open_work. A note written while
// outside text is in play waits for the owner to keep it. Copied from the Worker's tools/catalog.ts (memoryTools); its edges changed
// from the bot object's stores to `Database` in the account's scope.
import type { Database } from "@knightcode/bots-ports";
import { defineTool, type ToolRegistration } from "@knightcode/durable";
import { lit, num, obj, opt, str, union } from "@knightcode/schema";
import { type NoteInput, noteEndDate, NotesStore, siteOf } from "./notes.ts";
import { redactSecrets } from "./redact.ts";
import { OpenWork } from "./open-work.ts";

/** What the memory tools run on, and whether outside text started or entered the run going now. */
export interface MemoryToolContext {
	database: Database;
	accountId: string;
	botId: string;
	outside(): Promise<boolean>;
	/** Checks a note's quote against the owner's words, and whether a note written after outside text waits. */
	checkNote?: NoteCheck;
}

/**
 * The quote kept (only when the owner wrote it), and whether the note waits for the owner: without a check, a note
 * written after outside text always waits.
 */
export type NoteCheck = (
	note: { name: string; description: string; body: string; quote?: string },
	outside: boolean,
) => Promise<{ quote?: string; pending: boolean }>;

const text = (value: string, isError = false) => ({
	output: [{ type: "text" as const, text: value }],
	...(isError ? { isError } : {}),
});

/** The longest note about a site: how it works, not a copy of its pages. */
export const SITE_NOTE_MAX = 1500;

/** save_note, site_note, forget_note and open_work for one bot. */
export function memoryTools(context: MemoryToolContext): ToolRegistration[] {
	const { database, accountId, botId } = context;
	const notes = <T>(work: (store: NotesStore) => Promise<T>) =>
		database.account(accountId, (sql) => work(new NotesStore(sql, accountId, botId)));
	const work = <T>(run: (store: OpenWork) => Promise<T>) =>
		database.account(accountId, (sql) => run(new OpenWork(sql, accountId, botId)));
	// A note written while outside text is in play waits for the owner to keep it (and is labelled when shared).
	const save = async (
		fields: Pick<NoteInput, "name" | "description" | "body" | "type" | "site">,
		extra: { endsOn?: string; quote?: string } = {},
	) => {
		// Said back to the bot, so a secret is not kept half-redacted and it knows where such things go.
		const written = `${fields.name}\n${fields.description}\n${fields.body}`;
		if (redactSecrets(written) !== written)
			return text(
				"Not saved: a note cannot hold a password, key, code, card number or a link with a login in it. Keep credentials in the vault (request_secret or create_login) and note only what they are for.",
				true,
			);
		const outside = await context.outside();
		const checked = (await context.checkNote?.(
			{
				name: fields.name,
				description: fields.description,
				body: fields.body,
				...(extra.quote ? { quote: extra.quote } : {}),
			},
			outside,
		)) ?? { pending: outside };
		const note = await notes((store) =>
			store.write({
				...fields,
				outside,
				pending: checked.pending,
				...(extra.endsOn ? { endsOn: extra.endsOn } : {}),
				...(checked.quote ? { quote: checked.quote } : {}),
			}),
		);
		return text(
			note.pending
				? `Saved ${note.name}, but you read outside text in this run, so it waits for the owner to keep it before you can use it. Mention it to them.`
				: `Saved ${note.name}.`,
		);
	};
	return [
		defineTool({
			name: "save_note",
			description: "Remember one fact; reuse a name to correct it.",
			parameters: obj({
				name: str({ description: "short-kebab-name" }),
				description: str(),
				body: str(),
				type: opt(union([lit("fact"), lit("preference"), lit("decision"), lit("reference")])),
				until: opt(str()),
				quote: opt(str()),
			}),
			execute: async (args) => {
				const { until, quote, ...fields } = args;
				const endsOn = noteEndDate(until);
				if (until !== undefined && !endsOn) return text("until must be a day written YYYY-MM-DD.", true);
				return save(fields, { ...(endsOn ? { endsOn } : {}), ...(quote ? { quote } : {}) });
			},
		}) as ToolRegistration,
		defineTool({
			name: "site_note",
			description:
				"Remember how a website works (where things are, the steps that worked, what to avoid), so you get it back whenever you open that site. One note per site unless you name another; write the whole note each time, as it replaces the last.",
			deferred: true,
			parameters: obj({
				site: str({ description: "The site's address or host, e.g. github.com" }),
				body: str(),
				name: opt(str({ description: "short-kebab-name; defaults to site-<host>" })),
			}),
			execute: async (args) => {
				const site = siteOf(args.site);
				if (!site) return text(`${args.site} is not a site's address or host.`, true);
				const body = args.body.trim();
				if (!body) return text("Write what you learned about the site.", true);
				if (body.length > SITE_NOTE_MAX)
					return text(`Keep a site note under ${SITE_NOTE_MAX} characters: how the site works, not its pages.`, true);
				const name = args.name?.trim() || `site-${site.replace(/[^a-z0-9]+/g, "-")}`;
				return save({ name, description: `How ${site} works`, body, type: "reference", site });
			},
		}) as ToolRegistration,
		defineTool({
			name: "forget_note",
			description:
				"Forget a note when it is wrong or the owner asks you to forget something. Name it as the notes list does. You stop seeing it at once; the owner can bring it back from Memory for 30 days.",
			deferred: true,
			parameters: obj({ name: str() }),
			execute: async (args) => {
				const forgotten = await notes((store) => store.letGo(args.name.trim(), "forgotten"));
				return forgotten
					? text(`Forgot ${args.name.trim()}. The owner can bring it back from Memory for 30 days.`)
					: text(`No note called ${args.name}.`, true);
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
