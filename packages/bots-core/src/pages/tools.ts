// The bot's page tools (spec section 19): save_page writes one of its pages as HTML with its data and shows it as a card
// in the chat; read_page reads one back before a change, or lists the bot's pages. Copied from the Worker's BotObject
// (#libraryTools, its first two tools); their edges changed to `Database` in the account's scope, and the page's card
// written in the same transaction as the page.
import type { Page } from "@knightcode/bots-protocol";
import type { Database, Sql } from "@knightcode/bots-ports";
import { defineTool, type ToolRegistration } from "@knightcode/durable";
import { obj, opt, str, unknown as anyJson } from "@knightcode/schema";
import { addCard } from "../threads/host-entries.ts";
import { PAGE_TOOL_DESCRIPTION, PageStore } from "./pages.ts";

/** What the page tools write to, and what follows a saved page. */
export interface PageToolsContext {
	database: Database;
	accountId: string;
	botId: string;
	/** A page was saved: the chat shows its card, and clients showing the page load the new version. */
	saved(page: Page): Promise<void>;
}

const text = (value: unknown, isError = false) => ({
	output: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value) }],
	...(isError ? { isError } : {}),
});

/** A JSON tool argument; models often send an object as its JSON text, which is parsed back. */
function jsonArgument(value: unknown): unknown {
	if (typeof value !== "string") return value;
	try {
		return JSON.parse(value);
	} catch {
		return value;
	}
}

/** save_page and read_page for one bot. */
export function pageTools(context: PageToolsContext): ToolRegistration[] {
	const { database, accountId, botId } = context;
	const pages = <T>(work: (store: PageStore, sql: Sql) => Promise<T>) =>
		database.account(accountId, (sql) => work(new PageStore(sql, accountId), sql));
	return [
		defineTool({
			name: "save_page",
			description: PAGE_TOOL_DESCRIPTION,
			parameters: obj({
				pageId: opt(str({ description: "Your page's id, to replace it with a new version; omit to create a page" })),
				title: str(),
				icon: opt(str({ description: "One emoji for the page" })),
				html: str({ description: "The page body: HTML with inline <style> and <script>" }),
				data: opt(anyJson({ description: "A JSON object the page reads as page.data" })),
			}),
			execute: async (args) => {
				try {
					const data = jsonArgument(args.data);
					const blocks = [{ type: "html", id: "page", html: args.html, ...(data === undefined ? {} : { data }) }];
					// The page, its version and its card are written together.
					const page = await pages(async (store, sql) => {
						const saved = args.pageId
							? await store.update(
									args.pageId,
									{ kind: "bot", botId },
									{ title: args.title, blocks, ...(args.icon ? { icon: args.icon } : {}) },
								)
							: await store.create(botId, args.title, blocks, botId, args.icon);
						await addCard(sql, accountId, botId, {
							type: "page",
							pageId: saved.id,
							title: saved.title,
							version: saved.version,
							...(saved.icon ? { icon: saved.icon } : {}),
						});
						return saved;
					});
					await context.saved(page);
					return text(
						`Saved "${page.title}" (page ${page.id}, version ${page.version}); the owner sees it as a card in the chat that opens it, so a sentence or two about it is enough.`,
					);
				} catch (error) {
					return text(error instanceof Error ? error.message : String(error), true);
				}
			},
		}) as ToolRegistration,
		defineTool({
			name: "read_page",
			description: "Read one of your pages (its HTML and data) before changing it; without a pageId, list your pages.",
			deferred: true,
			parameters: obj({ pageId: opt(str()) }),
			execute: async ({ pageId }) => {
				if (!pageId)
					return text(
						(await pages((store) => store.list()))
							.filter((page) => page.ownerBotId === botId)
							.map(({ id, title, updatedAt }) => ({ id, title, updatedAt })),
					);
				const page = await pages((store) => store.get(pageId));
				if (!page) return text("No page with that id.", true);
				const code = page.blocks.find((block) => block.type === "html");
				return text(
					code
						? { title: page.title, icon: page.icon, version: page.version, html: code.html, data: code.data }
						: { title: page.title, version: page.version, blocks: page.blocks },
				);
			},
		}) as ToolRegistration,
	];
}
