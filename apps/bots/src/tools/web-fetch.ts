// Web search and fetch for Workers (spec section 5): plain fetch, no Node modules. Fetch goes through the guarded fetch
// (public addresses only, by what each hop resolves to; at most 5 redirects) and returns bounded readable text. Search reads DuckDuckGo's HTML
// results, as the CLI's search does without a key.
import { defineTool } from "@knightcode/durable";
import { obj, str } from "@knightcode/schema";
import { ASKED_OWNER } from "../bot/model-reply.ts";
import { guardedFetch } from "../connectors/guarded-fetch.ts";

/** Puts a question card up for the owner and adds it to their inbox, as ask_owner does. */
export type AskOwner = (card: { question: string; choices: string[]; allowOther: boolean }) => Promise<void>;

const MAX_BYTES = 1_000_000;
const MAX_TEXT = 20_000;
const TIMEOUT_MS = 15_000;
const USER_AGENT = "KnightCodeBots/1.0 (+https://bots.knightcode.dev)";


const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
export const decodeEntities = (text: string) =>
	text.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (whole, code: string) =>
		code[0] === "#"
			? String.fromCodePoint(code[1]?.toLowerCase() === "x" ? Number.parseInt(code.slice(2), 16) : Number(code.slice(1)))
			: (ENTITIES[code.toLowerCase()] ?? whole),
	);

/** Readable text from HTML: no scripts, styles or tags, block breaks kept as newlines. */
export function htmlToText(html: string): string {
	return decodeEntities(
		html
			.replace(/<!--[\s\S]*?(?:-->|$)/g, "")
			.replace(/<(script|style|noscript|svg|head)\b[\s\S]*?<\/\1>/gi, "")
			.replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)\b[^>]*>/gi, "\n")
			.replace(/<[^>]+>/g, ""),
	)
		.replace(/[ \t]+/g, " ")
		.replace(/\n\s*\n\s*/g, "\n\n")
		.trim();
}

/** Text from bytes in the declared charset (the header, else an HTML meta tag), UTF-8 when unknown or unsupported. */
export function decodeBody(bytes: Uint8Array, contentType: string): string {
	const head = new TextDecoder("latin1").decode(bytes.subarray(0, 2048));
	const label =
		/charset=["']?([\w-]+)/i.exec(contentType)?.[1] ?? /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1] ?? "utf-8";
	try {
		return new TextDecoder(label).decode(bytes);
	} catch {
		return new TextDecoder().decode(bytes);
	}
}

/** At most `max` characters, never ending on half of a surrogate pair. */
export function clip(text: string, max: number): string {
	if (text.length <= max) return text;
	const end = /[\uD800-\uDBFF]/.test(text[max - 1]!) ? max - 1 : max;
	return `${text.slice(0, end)}\n…(truncated)`;
}

async function readCapped(response: Response): Promise<string> {
	const reader = response.body?.getReader();
	if (!reader) return "";
	const chunks: Uint8Array[] = [];
	let size = 0;
	while (size < MAX_BYTES) {
		const { done, value } = await reader.read();
		if (done) break;
		chunks.push(value);
		size += value.length;
	}
	await reader.cancel().catch(() => undefined);
	const bytes = new Uint8Array(Math.min(size, MAX_BYTES));
	let offset = 0;
	for (const chunk of chunks) {
		const part = chunk.subarray(0, bytes.length - offset);
		bytes.set(part, offset);
		offset += part.length;
	}
	return decodeBody(bytes, response.headers.get("content-type") ?? "");
}

export async function webFetch(url: string): Promise<{ url: string; status: number; title?: string; text: string }> {
	if (!/^https?:\/\//i.test(url)) throw new Error("Only http and https addresses can be fetched.");
	// Every hop is checked by what the name resolves to, not only how it is spelled (connectors' guarded fetch).
	const response = await guardedFetch(
		url,
		{
			headers: { "user-agent": USER_AGENT, accept: "text/html,text/plain,application/json;q=0.9,*/*;q=0.5" },
			signal: AbortSignal.timeout(TIMEOUT_MS),
		},
		{ allowPrivate: [] },
	);
	const type = response.headers.get("content-type") ?? "";
	if (!/text|json|xml|javascript/.test(type) && type) {
		await response.body?.cancel();
		return { url: response.url || url, status: response.status, text: `(${type} content is not text)` };
	}
	const body = await readCapped(response);
	// JSON (and XML, plain text) stays as it came; only HTML is turned into readable text.
	const html = /html/.test(type) || (!/json|xml|plain/.test(type) && /^\s*</.test(body));
	const title = html ? /<title[^>]*>([\s\S]*?)<\/title>/i.exec(body)?.[1] : undefined;
	const text = html ? htmlToText(body) : body;
	return {
		url: response.url || url,
		status: response.status,
		...(title ? { title: decodeEntities(title).trim() } : {}),
		text: clip(text, MAX_TEXT),
	};
}

export type SearchResult = { title: string; url: string; snippet: string };

/** Results from DuckDuckGo's HTML page; its redirect links are unwrapped to the destination. */
export function parseDuckDuckGo(html: string): SearchResult[] {
	const results: SearchResult[] = [];
	const anchors = [...html.matchAll(/<a\b([^>]*\bclass="result__a"[^>]*)>([\s\S]*?)<\/a>/g)];
	anchors.forEach((anchor, index) => {
		const href = /\bhref="([^"]+)"/.exec(anchor[1]!)?.[1];
		if (!href) return;
		let url = decodeEntities(href);
		const wrapped = /[?&]uddg=([^&]+)/.exec(url);
		if (wrapped) url = decodeURIComponent(wrapped[1]!);
		if (url.startsWith("//")) url = `https:${url}`;
		const chunk = html.slice(anchor.index, anchors[index + 1]?.index ?? html.length);
		const snippet = /\bclass="result__snippet"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/.exec(chunk)?.[1] ?? "";
		results.push({ title: htmlToText(anchor[2]!), url, snippet: htmlToText(snippet) });
	});
	return results;
}

/**
 * DuckDuckGo's results, or an error when it sent its "are you a bot" check instead (status 202, no results): that is
 * not an empty search, and the bot must not tell the owner nothing was found.
 */
export function searchResults(html: string): SearchResult[] {
	const results = parseDuckDuckGo(html);
	if (results.length === 0 && (html.includes("anomaly-modal") || /bots use DuckDuckGo/i.test(html))) throw new SearchBlocked();
	return results;
}

export class SearchBlocked extends Error {
	constructor() {
		super("Web search is unavailable right now: the search engine asked for a human check instead of answering. This is not 'no results': tell the owner search is blocked.");
	}
}

/** The card a blocked search puts up when the bot has a computer, whose browser can still search. */
export const BLOCKED_SEARCH_CARD = {
	question: "Web search is blocked right now (the search engine wants a human check). Search with my computer's browser instead?",
	choices: ["Allow", "Don't search"],
	allowOther: false,
};

export async function webSearch(query: string): Promise<SearchResult[]> {
	const response = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, {
		headers: { "user-agent": USER_AGENT },
		signal: AbortSignal.timeout(TIMEOUT_MS),
	});
	if (!response.ok) throw new Error(`Search failed (${response.status}).`);
	return searchResults(await readCapped(response)).slice(0, 8);
}

const text = (value: unknown) => ({ output: [{ type: "text" as const, text: JSON.stringify(value) }] });
const failure = (error: unknown) => ({
	output: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }],
	isError: true,
});

/**
 * `entered` runs when web text reaches the run: from then on the run carries the outside mark (spec section 24).
 * `askOwner`, given to a bot with a computer: a blocked search asks the owner itself whether to search with the
 * computer's browser, so the owner gets the choice whatever the model would have said.
 */
export const webTools = (entered: () => Promise<void> = async () => {}, askOwner?: AskOwner) => {
	const outside = async <T>(result: T) => {
		await entered();
		return text(result);
	};
	const searchFailed = async (error: unknown) => {
		if (!(error instanceof SearchBlocked) || !askOwner) return failure(error);
		await askOwner(BLOCKED_SEARCH_CARD);
		return {
			output: [
				{
					type: "text" as const,
					text: `Web search is blocked, so the owner was asked whether you may search with your computer's browser (browser_navigate to a search page) instead. ${ASKED_OWNER}`,
				},
			],
		};
	};
	return [
		defineTool({
			name: "web_search",
			description: "Search the web. Returns titles, links and snippets.",
			parameters: obj({ query: str() }),
			execute: async ({ query }) => webSearch(query).then(outside, searchFailed),
		}),
		defineTool({
			name: "web_fetch",
			description: "Read a public web page as text (bounded).",
			parameters: obj({ url: str() }),
			execute: async ({ url }) => webFetch(url).then(outside, failure),
		}),
	];
};
