// Pages (spec section 19): documents and live dashboards bots build. A bot writes a page as HTML with its data (an
// `html` block), which the client runs in a sandboxed frame with no network; older pages are structured blocks the UI
// renders with its own components. A bot edits only pages it created; the user edits any page. Every change is a new
// version. Buttons and a page's own actions run a routine or a connector action as a user-started run.
// Copied from the Worker's pages/pages.ts; the store's edge changed from the user object's SQLite to `Sql` in the
// account's scope, and a page's share link (D1's `shared_pages`) moved in beside it.
import {
	type Page,
	type PageBlock,
	PageSchema,
	type PageSummary,
	parse,
	ProtocolError,
} from "@knightcode/bots-protocol";
import type { Sql } from "@knightcode/bots-ports";
import { randomToken } from "../auth/util.ts";

/** What the model is told about pages: the format and the runtime the client gives a page. */
export const PAGE_TOOL_DESCRIPTION = `Create or replace a page: a document, report, tracker or dashboard the owner opens from the chat and the Pages library. Use it whenever the owner asks for a page, dashboard, report or anything they will look at again; never paste the page into chat instead.
Write the page as HTML with inline <style> and <script> (no <html>/<head> needed). It runs in a sandbox with NO network: no fetch, no external scripts, fonts or images. Put the content in the HTML, or as JSON in \`data\` read with \`page.data\`; draw charts with inline SVG or divs; images only as data: URIs.
Built-in styles: body, headings, tables and buttons are already styled for the app's theme; classes .card, .grid (responsive columns), .row, .muted, .faint, .num, .stat (big number), .badge, .scroll. Theme colors as CSS variables: --bg --surface --surface-2 --text --text-2 --text-3 --border --accent --on-accent --danger --success --warning --font --mono. page.theme is "light" or "dark".
Actions go through the app with the owner's approval rules: page.runRoutine(routineId, label) runs one of your routines; page.runAction(appId, tool, args, label) runs a connected app's tool; links open in a new tab.
To change a page, pass its pageId with the complete new HTML (read_page shows the current one). Pick one emoji as the icon.`;

export class PageRefused extends Error {
	constructor(reason: string) {
		super(reason);
		this.name = "PageRefused";
	}
}

/** Markup or script anywhere in a block's text: refused, though the UI would render it as plain text anyway. */
const MARKUP =
	/<\s*\/?\s*(script|iframe|object|embed|style|link|meta|img|svg|a|div|span|form|input|button|html|body|base)\b|\bon[a-z]+\s*=|javascript:|data:text\/html/i;

function scan(value: unknown, path: string): void {
	if (typeof value === "string") {
		if (MARKUP.test(value))
			throw new PageRefused(`${path} carries HTML or script; pages hold Markdown text and structured blocks only`);
		return;
	}
	if (Array.isArray(value)) value.forEach((item, index) => scan(item, `${path}/${index}`));
	else if (value && typeof value === "object")
		for (const [key, item] of Object.entries(value)) scan(item, `${path}/${key}`);
}

const BLOCKS_MAX = 500;

/**
 * The blocks, checked against the block schema (no other block types or fields) and free of markup, except a code
 * block's own HTML: that runs only in the client's sandboxed, network-less frame.
 */
export function validateBlocks(blocks: unknown): PageBlock[] {
	let parsed: PageBlock[];
	try {
		parsed = parse(PageSchema.properties.blocks, blocks) as PageBlock[];
	} catch (error) {
		throw new PageRefused(
			error instanceof ProtocolError ? `${error.path || "blocks"}: ${error.message}` : "not page blocks",
		);
	}
	if (parsed.length > BLOCKS_MAX) throw new PageRefused(`blocks: at most ${BLOCKS_MAX} blocks`);
	parsed.forEach((block, index) => scan(block.type === "html" ? { ...block, html: "" } : block, `blocks/${index}`));
	return parsed;
}

/** One emoji (or a short symbol), or nothing. */
const cleanIcon = (icon: string | undefined) => {
	const trimmed = icon?.trim();
	return trimmed && [...trimmed].length <= 4 && !/[<>]/.test(trimmed) ? trimmed : undefined;
};

/** A code page's visible text, for search and Markdown export. */
export function htmlText(html: string): string {
	return html
		.replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
		.replace(/<br\s*\/?>|<\/(p|div|h[1-6]|li|tr|section|article|header)>/gi, "\n")
		.replace(/<[^>]+>/g, " ")
		.replace(/&nbsp;/g, " ")
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/[ \t]+/g, " ")
		.replace(/\n\s*\n+/g, "\n\n")
		.trim();
}

/** Who is editing: the user (any page) or a bot (its own pages only). */
export type Editor = { kind: "user" } | { kind: "bot"; botId: string };

type Row = {
	id: string;
	title: string;
	icon: string | null;
	owner_bot: string;
	pinned: boolean;
	version: number;
	blocks: PageBlock[];
	updated_at: string | number;
};

const toPage = (row: Row): Page => ({
	id: row.id,
	title: row.title,
	...(row.icon ? { icon: row.icon } : {}),
	ownerBotId: row.owner_bot,
	pinned: row.pinned,
	version: row.version,
	blocks: row.blocks,
	updatedAt: Number(row.updated_at),
});

/** The account's pages and their versions. Run a change in one transaction: a page and its version are written together. */
export class PageStore {
	readonly #sql: Sql;
	readonly #accountId: string;

	constructor(sql: Sql, accountId: string) {
		this.#sql = sql;
		this.#accountId = accountId;
	}

	async create(ownerBotId: string, title: string, blocks: unknown, author: string, icon?: string): Promise<Page> {
		const checked = validateBlocks(blocks);
		const id = `page_${crypto.randomUUID()}`;
		const now = Date.now();
		const name = title.trim().slice(0, 200) || "Untitled";
		await this.#sql.query(
			"INSERT INTO pages (id, account_id, title, icon, owner_bot, version, blocks, updated_at) VALUES ($1, $2, $3, $4, $5, 1, $6::jsonb, $7)",
			[id, this.#accountId, name, cleanIcon(icon) ?? null, ownerBotId, JSON.stringify(checked), now],
		);
		await this.#addVersion(id, 1, name, checked, author, now);
		return (await this.get(id))!;
	}

	async get(id: string): Promise<Page | undefined> {
		const { rows } = await this.#sql.query<Row>("SELECT * FROM pages WHERE id = $1", [id]);
		return rows[0] ? toPage(rows[0]) : undefined;
	}

	/** The pages, pinned first; `query` matches a title or any text in the blocks. */
	async list(query = ""): Promise<PageSummary[]> {
		const { rows } = await this.#sql.query<Row>(
			`SELECT * FROM pages WHERE $1 = '' OR strpos(lower(title), $1) > 0 OR strpos(lower(blocks::text), $1) > 0
			 ORDER BY pinned DESC, updated_at DESC`,
			[query.toLowerCase()],
		);
		return rows.map((row) => ({
			id: row.id,
			title: row.title,
			...(row.icon ? { icon: row.icon } : {}),
			ownerBotId: row.owner_bot,
			pinned: row.pinned,
			updatedAt: Number(row.updated_at),
		}));
	}

	/** A new version of the page; refused for a bot editing another bot's page, and for a stale base version. */
	async update(
		id: string,
		editor: Editor,
		change: { title?: string; icon?: string; blocks?: unknown; baseVersion?: number },
	): Promise<Page> {
		// Locked: two edits at once make two versions, one after the other.
		const { rows } = await this.#sql.query<Row>("SELECT * FROM pages WHERE id = $1 FOR UPDATE", [id]);
		const current = rows[0] ? toPage(rows[0]) : undefined;
		if (!current) throw new PageRefused("no such page");
		if (editor.kind === "bot" && editor.botId !== current.ownerBotId)
			throw new PageRefused("a bot edits only pages it created");
		if (change.baseVersion !== undefined && change.baseVersion !== current.version)
			throw new PageRefused("the page changed since it was read");
		const blocks = change.blocks === undefined ? current.blocks : validateBlocks(change.blocks);
		const title = change.title?.trim().slice(0, 200) || current.title;
		const version = current.version + 1;
		const now = Date.now();
		const icon = change.icon === undefined ? (current.icon ?? null) : (cleanIcon(change.icon) ?? null);
		await this.#sql.query(
			"UPDATE pages SET title = $1, icon = $2, version = $3, blocks = $4::jsonb, updated_at = $5 WHERE id = $6",
			[title, icon, version, JSON.stringify(blocks), now, id],
		);
		await this.#addVersion(id, version, title, blocks, editor.kind === "user" ? "user" : editor.botId, now);
		return (await this.get(id))!;
	}

	/** One stored version of the page, whole. */
	async version(id: string, version: number): Promise<Page | undefined> {
		const current = await this.get(id);
		const { rows } = await this.#sql.query<{ title: string; blocks: PageBlock[]; at: string | number }>(
			"SELECT title, blocks, at FROM page_versions WHERE page_id = $1 AND version = $2",
			[id, version],
		);
		const row = rows[0];
		if (!current || !row) return undefined;
		return { ...current, title: row.title, blocks: row.blocks, version, updatedAt: Number(row.at) };
	}

	async versions(id: string): Promise<{ version: number; author: string; at: number }[]> {
		const { rows } = await this.#sql.query<{ version: number; author: string; at: string | number }>(
			"SELECT version, author, at FROM page_versions WHERE page_id = $1 ORDER BY version DESC",
			[id],
		);
		return rows.map((row) => ({ version: row.version, author: row.author, at: Number(row.at) }));
	}

	async pin(id: string, pinned: boolean): Promise<void> {
		await this.#sql.query("UPDATE pages SET pinned = $1 WHERE id = $2", [pinned, id]);
	}

	/** Deletes the page; its versions and its share link go with it. */
	async delete(id: string, editor: Editor): Promise<void> {
		const current = await this.get(id);
		if (!current) return;
		if (editor.kind === "bot" && editor.botId !== current.ownerBotId)
			throw new PageRefused("a bot edits only pages it created");
		await this.#sql.query("DELETE FROM pages WHERE id = $1", [id]);
	}

	/** Markdown export: text as is, tables as Markdown tables, charts and widgets as their data. */
	async markdown(id: string): Promise<string> {
		const page = await this.get(id);
		if (!page) throw new PageRefused("no such page");
		return pageMarkdown(page);
	}

	/** The token of the page's share link, when it is shared. */
	async shareToken(id: string): Promise<string | undefined> {
		const { rows } = await this.#sql.query<{ token: string }>("SELECT token FROM shared_pages WHERE page_id = $1", [
			id,
		]);
		return rows[0]?.token;
	}

	/** Shares the page by link (a link it has stays the same), or makes it private again. */
	async setShare(id: string, access: "private" | "link"): Promise<void> {
		if (access === "private") await this.#sql.query("DELETE FROM shared_pages WHERE page_id = $1", [id]);
		else
			await this.#sql.query(
				"INSERT INTO shared_pages (token, account_id, page_id, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT (account_id, page_id) DO NOTHING",
				[randomToken(18), this.#accountId, id, Date.now()],
			);
	}

	#addVersion(id: string, version: number, title: string, blocks: PageBlock[], author: string, at: number) {
		return this.#sql.query(
			"INSERT INTO page_versions (account_id, page_id, version, title, blocks, author, at) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)",
			[this.#accountId, id, version, title, JSON.stringify(blocks), author, at],
		);
	}
}

/** A page as Markdown: text as is, tables as Markdown tables, charts and widgets as their data. */
export function pageMarkdown(page: Page): string {
	const lines = [`# ${page.title}`, ""];
	for (const block of page.blocks) {
		if (block.type === "text") lines.push(block.text, "");
		else if (block.type === "html") lines.push(htmlText(block.html), "");
		else if (block.type === "table")
			lines.push(
				`| ${block.columns.join(" | ")} |`,
				`| ${block.columns.map(() => "---").join(" | ")} |`,
				...block.rows.map((row) => `| ${row.map((cell) => String(cell ?? "")).join(" | ")} |`),
				"",
			);
		else if (block.type === "chart")
			lines.push(
				`_${block.spec.title ?? "Chart"}_: ${block.spec.series.map((s) => `${s.name} ${s.values.join(", ")}`).join("; ")}`,
				"",
			);
		else if (block.type === "widget") lines.push(`**${block.title}**: ${JSON.stringify(block.data ?? null)}`, "");
		else if (block.type === "image" || block.type === "file")
			lines.push(`[${block.type === "image" ? block.alt : block.name}](file:${block.fileId})`, "");
	}
	return lines.join("\n");
}

/** The page a share link names, and its account: for anyone holding the token. Runs in the system scope. */
export async function sharedPage(sql: Sql, token: string): Promise<{ accountId: string; page: Page } | undefined> {
	const { rows } = await sql.query<Row & { account_id: string }>(
		"SELECT p.* FROM shared_pages s JOIN pages p ON p.id = s.page_id WHERE s.token = $1",
		[token],
	);
	return rows[0] ? { accountId: rows[0].account_id, page: toPage(rows[0]) } : undefined;
}
