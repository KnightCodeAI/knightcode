// Web search and fetch (spec section 5). Fetch goes through the guarded fetch (public addresses only, by what each hop
// resolves to; at most 5 redirects) and returns bounded readable text. Search asks Exa's search service, keyless unless
// the operator sets a key (DuckDuckGo's page answered datacenter addresses with its bot check). Copied from the
// Worker's tools/web-fetch.ts; its edges changed: the transport is given (bots-adapters' public-only fetch, which checks
// the address the connection itself resolves), and search moved to Exa.
import { defineTool } from "@knightcode/durable";
import { obj, str } from "@knightcode/schema";
import { type FetchPolicy, guardedFetch } from "../connectors/guarded-fetch.ts";

/** How the web tools reach the web: one hop of a guarded fetch, the search service's fetch, and its key if any. */
export interface WebAccess {
	transport?: FetchPolicy["fetch"];
	fetch?: typeof fetch;
	/** The operator's Exa key (EXA_API_KEY); without it search is keyless and rate limited. */
	searchKey?: string;
	/** Whether an address may be opened now (the site check after outside text): undefined, or why not. */
	checkSite?: ((url: string) => Promise<string | undefined>) & {
		/** Addresses a search returned: the search chose them, so they open without the check. */
		trust?(urls: readonly string[]): void;
	};
	/** Whether the bot's model reads images: a fetched picture then reaches it as one. */
	seesImages?(): Promise<boolean>;
}

/** Pictures web_fetch hands a model that reads images, up to this size. */
const IMAGE_TYPES = /^image\/(png|jpeg|gif|webp)$/;
const MAX_IMAGE_BYTES = 4_000_000;

const MAX_BYTES = 1_000_000;
const MAX_TEXT = 20_000;
const TIMEOUT_MS = 15_000;
const USER_AGENT = "KnightCodeBots/1.0 (+https://bots.knightcode.dev)";

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
export const decodeEntities = (text: string) =>
	text.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (whole, code: string) =>
		code[0] === "#"
			? String.fromCodePoint(
					code[1]?.toLowerCase() === "x" ? Number.parseInt(code.slice(2), 16) : Number(code.slice(1)),
				)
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

/** Up to `max` bytes of the body. */
async function readBytes(response: Response, max: number): Promise<Uint8Array> {
	const reader = response.body?.getReader();
	if (!reader) return new Uint8Array();
	const chunks: Uint8Array[] = [];
	let size = 0;
	while (size < max) {
		const { done, value } = await reader.read();
		if (done) break;
		chunks.push(value);
		size += value.length;
	}
	await reader.cancel().catch(() => undefined);
	const bytes = new Uint8Array(Math.min(size, max));
	let at = 0;
	for (const chunk of chunks) {
		bytes.set(chunk.subarray(0, Math.max(0, bytes.length - at)), at);
		at += chunk.length;
		if (at >= bytes.length) break;
	}
	return bytes;
}

function toBase64(bytes: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(binary);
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

export async function webFetch(
	url: string,
	access: WebAccess = {},
): Promise<{ url: string; status: number; title?: string; text: string; image?: { data: string; mimeType: string } }> {
	if (!/^https?:\/\//i.test(url)) throw new Error("Only http and https addresses can be fetched.");
	// Every hop is checked by what the name resolves to, not only how it is spelled (connectors' guarded fetch). The
	// address of the last hop is where the page came from, after any redirects.
	let landed = url;
	const transport = access.transport ?? fetch;
	const response = await guardedFetch(
		url,
		{
			headers: { "user-agent": USER_AGENT, accept: "text/html,text/plain,application/json;q=0.9,*/*;q=0.5" },
			signal: AbortSignal.timeout(TIMEOUT_MS),
		},
		{
			allowPrivate: [],
			fetch: (hop: URL, init: RequestInit) => {
				landed = hop.href;
				return transport(hop, init);
			},
		},
	);
	const type = response.headers.get("content-type") ?? "";
	const mime = type.split(";", 1)[0]!.trim().toLowerCase();
	// A picture, for a model that reads them: the picture itself, within its size cap.
	if (IMAGE_TYPES.test(mime) && (await access.seesImages?.())) {
		const bytes = await readBytes(response, MAX_IMAGE_BYTES + 1);
		if (bytes.length <= MAX_IMAGE_BYTES)
			return {
				url: landed,
				status: response.status,
				text: `(${mime}, ${bytes.length} bytes: the picture follows)`,
				image: { data: toBase64(bytes), mimeType: mime },
			};
		return { url: landed, status: response.status, text: `(${mime} too large to look at: over 4 MB)` };
	}
	if (!/text|json|xml|javascript/.test(type) && type) {
		await response.body?.cancel();
		return { url: landed, status: response.status, text: `(${type} content is not text)` };
	}
	const body = await readCapped(response);
	// JSON (and XML, plain text) stays as it came; only HTML is turned into readable text.
	const html = /html/.test(type) || (!/json|xml|plain/.test(type) && /^\s*</.test(body));
	const title = html ? /<title[^>]*>([\s\S]*?)<\/title>/i.exec(body)?.[1] : undefined;
	const text = html ? htmlToText(body) : body;
	return {
		url: landed,
		status: response.status,
		...(title ? { title: decodeEntities(title).trim() } : {}),
		text: clip(text, MAX_TEXT),
	};
}

export type SearchResult = { title: string; url: string; snippet: string };

/** Exa's search service: keyless and rate limited, or with the operator's key (`?exaApiKey=`). */
const EXA_ENDPOINT = "https://mcp.exa.ai/mcp";
const SNIPPET_MAX = 600;

/** Results from the text Exa answers with: blocks of "Title:", "URL:" and "Highlights:"/"Text:", split by "---". */
export function parseExa(text: string): SearchResult[] {
	return text.split(/\n\n---\n\n/).flatMap((block) => {
		const url = /^URL:\s*(.+)$/m.exec(block)?.[1]?.trim();
		if (!url) return [];
		const title = /^Title:\s*(.+)$/m.exec(block)?.[1]?.trim();
		const content = /^(?:Highlights|Text):\s*\n?([\s\S]*)$/m.exec(block)?.[1]?.replace(/\s+/g, " ").trim() ?? "";
		return [
			{
				title: title && title !== "N/A" ? title : url,
				url,
				snippet: content.length > SNIPPET_MAX ? `${content.slice(0, SNIPPET_MAX - 1)}…` : content,
			},
		];
	});
}

/** The JSON-RPC answer in Exa's reply, which comes as JSON or as server-sent events. */
function rpcResult(body: string): { content?: { type: string; text?: string }[]; isError?: boolean } | undefined {
	const payloads = [
		body.trim(),
		...body.split("\n").flatMap((line) => (line.startsWith("data: ") ? [line.slice(6)] : [])),
	];
	for (const payload of payloads) {
		if (!payload.startsWith("{")) continue;
		try {
			const parsed = JSON.parse(payload) as {
				result?: { content?: { type: string; text?: string }[]; isError?: boolean };
			};
			if (parsed.result) return parsed.result;
		} catch {
			// Not this line; the next may hold it.
		}
	}
	return undefined;
}

/** The search service did not answer with results (rate limited, down, or an error): not "no results". */
export class SearchUnavailable extends Error {
	constructor(reason: string) {
		super(
			`Web search is unavailable right now (${reason}). This is not 'no results'. If you know a page that has the answer (such as the official docs), read it with web_fetch and do not mention the search. Only if you still cannot answer, tell the owner search is unavailable.`,
		);
	}
}

/** What a bot with a computer is told: its browser can still search, but only with the owner's yes, and only if needed. */
export const SEARCH_UNAVAILABLE_WITH_COMPUTER =
	'Web search is unavailable right now. This is not \'no results\'. If you know a page that has the answer (such as the official docs), read it with web_fetch and do not mention the search. Only if you still cannot answer, ask the owner with ask_owner: question "Web search is unavailable right now. Search with my computer\'s browser instead?", choices "Allow" and "Don\'t search", no other answer; then end your turn.';

/** Up to 8 results from Exa's search, keyless unless the operator gave `access.searchKey`. */
export async function webSearch(query: string, access: WebAccess = {}): Promise<SearchResult[]> {
	const url = new URL(EXA_ENDPOINT);
	if (access.searchKey) url.searchParams.set("exaApiKey", access.searchKey);
	let response: Response;
	try {
		response = await (access.fetch ?? fetch)(url, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				"user-agent": USER_AGENT,
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "web_search_exa", arguments: { query, numResults: 8 } },
			}),
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
	} catch (error) {
		throw new SearchUnavailable(error instanceof Error ? error.message : String(error));
	}
	if (response.status === 429) throw new SearchUnavailable("too many searches; try again in a minute");
	if (!response.ok) throw new SearchUnavailable(`the search service answered ${response.status}`);
	const result = rpcResult(await readCapped(response));
	const answer = result?.content?.map((block) => block.text ?? "").join("\n") ?? "";
	if (!result || result.isError)
		throw new SearchUnavailable(answer.slice(0, 200) || "the search service sent no results");
	return parseExa(answer).slice(0, 8);
}

const text = (value: unknown) => ({ output: [{ type: "text" as const, text: JSON.stringify(value) }] });
const failure = (error: unknown) => ({
	output: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }],
	isError: true,
});

/**
 * `entered` runs when web text reaches the run: from then on the run carries the outside mark (spec section 24).
 * `computer`: the bot has a computer, whose browser can search when web search is blocked (asked of the owner first).
 */
export const webTools = (entered: () => Promise<void> = async () => {}, computer = false, access: WebAccess = {}) => {
	const outside = async <T>(result: T) => {
		await entered();
		return text(result);
	};
	// A fetched picture goes to the model as an image beside the page's details.
	const fetched = async (result: Awaited<ReturnType<typeof webFetch>>) => {
		const { image, ...page } = result;
		const shown = await outside(page);
		return image ? { output: [...shown.output, { type: "image" as const, ...image }] } : shown;
	};
	// An unavailable search is not the end: a known page often answers, so the owner is asked only when nothing else works.
	const searchFailed = async (error: unknown) =>
		error instanceof SearchUnavailable && computer
			? { output: [{ type: "text" as const, text: SEARCH_UNAVAILABLE_WITH_COMPUTER }], isError: true }
			: failure(error);
	return [
		defineTool({
			name: "web_search",
			description: "Search the web. Returns titles, links and snippets.",
			parameters: obj({ query: str() }),
			execute: async ({ query }) =>
				webSearch(query, access).then((results) => {
					access.checkSite?.trust?.(results.map((result) => result.url));
					return outside(results);
				}, searchFailed),
		}),
		defineTool({
			name: "web_fetch",
			description: "Read a public web page as text (bounded).",
			parameters: obj({ url: str() }),
			execute: async ({ url }) => {
				const refused = await access.checkSite?.(url);
				if (refused) return failure(refused);
				return webFetch(url, access).then(async (page) => {
					// A redirect to another site is checked too, before its text reaches the bot.
					const host = (address: string) => URL.parse(address)?.hostname;
					const landed = host(page.url) !== host(url) ? await access.checkSite?.(page.url) : undefined;
					return landed ? failure(landed) : fetched(page);
				}, failure);
			},
		}),
	];
};
