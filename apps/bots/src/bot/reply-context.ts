// A reply or a quote travels in the user's message itself, as tags ahead of the text: the model reads what the person
// answered, and the transcript strips the tags again to show the pill, so nothing else has to store it.
const REPLY = /^<reply-to id="([^"]*)">([\s\S]*?)<\/reply-to>\n?/;
const QUOTE = /^<quote>([\s\S]*?)<\/quote>\n?/;

/** Keeps a closing tag inside quoted text from ending the tag early. */
const escape = (text: string) => text.replace(/<\//g, "<\\/");
const unescape = (text: string) => text.replace(/<\\\//g, "</");

export interface ReplyContext {
	replyTo?: string;
	/** The replied message's text, for the model; the transcript looks it up by id. */
	replyText?: string;
	quote?: string;
}

/** The text the model receives: the context tags, a blank line, then what the person typed. */
export function withReplyContext(text: string, context: ReplyContext): string {
	let head = "";
	if (context.replyTo)
		head += `<reply-to id="${context.replyTo.replace(/"/g, "")}">${escape((context.replyText ?? "").slice(0, 600))}</reply-to>\n`;
	if (context.quote) head += `<quote>${escape(context.quote.slice(0, 600))}</quote>\n`;
	return head ? `${head}\n${text}` : text;
}

/** Splits a user message back into its context and the person's own text. */
export function splitReplyContext(text: string): { text: string; replyTo?: string; quote?: string } {
	let rest = text;
	let replyTo: string | undefined;
	let quote: string | undefined;
	const reply = REPLY.exec(rest);
	if (reply) {
		replyTo = reply[1];
		rest = rest.slice(reply[0].length);
	}
	const quoted = QUOTE.exec(rest);
	if (quoted) {
		quote = unescape(quoted[1]!);
		rest = rest.slice(quoted[0].length);
	}
	if (!replyTo && quote === undefined) return { text };
	return {
		text: rest.replace(/^\n/, ""),
		...(replyTo ? { replyTo } : {}),
		...(quote !== undefined ? { quote } : {}),
	};
}

export type ToolCall = { id?: string; name?: string; arguments?: Record<string, unknown> };

const host = (value: unknown): string => {
	try {
		return new URL(String(value)).hostname.replace(/^www\./, "");
	} catch {
		return String(value ?? "").slice(0, 40);
	}
};

/** What a running tool call means in a few words. */
export function activityOf(call: ToolCall): string {
	const args = call.arguments ?? {};
	switch (call.name) {
		case "web_search":
			return args.query ? `Searching the web for ${String(args.query).slice(0, 60)}` : "Searching the web";
		case "web_fetch":
			return `Reading ${host(args.url)}`;
		case "browser_navigate":
			return `Opening ${host(args.url)}`;
		case "browser_snapshot":
		case "browser_act":
			return "Using the browser";
		case "computer_screenshot":
		case "computer_act":
			return "Using the computer";
		case "save_note":
			return "Saving a note";
		case "read_skill":
		case "read_knowledge":
			return "Reading its notes";
		default:
			return "Working on it";
	}
}
