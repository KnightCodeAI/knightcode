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

/** What a running tool call means in a few words (the reference's phrases). */
export function activityOf(call: ToolCall): string {
	const args = call.arguments ?? {};
	switch (call.name) {
		case "set_status":
			return statusOf(args.status) ?? "Working on it";
		case "web_search":
			return "Digging around";
		case "web_fetch":
		case "read_page":
		case "read_history":
		case "search_history":
			return "Doing some reading";
		case "browser_navigate":
		case "browser_snapshot":
		case "browser_act":
			return "Clicking through pages";
		case "computer_screenshot":
		case "computer_act":
		case "show_screen":
			return "Clicking around";
		case "bash":
		case "run_on_my_computer":
			return "Running a few commands";
		case "read":
		case "read_skill":
		case "read_knowledge":
			return "Reading the file";
		case "write":
		case "edit":
		case "save_note":
		case "save_page":
			return "Jotting it down";
		case "share_file":
			return "Moving files over";
		case "generate_image":
			return "Sketching something up";
		case "start_coding_task":
			return "Writing some code";
		case "ask_owner":
		case "request_secret":
		case "request_takeover":
			return "Needs your input";
		case "message_bot":
			return typeof args.to === "string" && args.to.trim() ? `Checking with ${args.to.trim().slice(0, 40)}` : "Checking with another Bot";
		case "send_email":
		case "comment_on_github":
			return "Sending a message";
		default:
			return "Working on it";
	}
}

/** A status the bot set, tidied: one line, capitalized, no "is" in front or period after. */
export function statusOf(value: unknown): string | undefined {
	const line = typeof value === "string" ? value.replace(/\s+/g, " ").trim().replace(/^is\s+/i, "").replace(/\.$/, "") : "";
	return line ? line.charAt(0).toUpperCase() + line.slice(1, 60) : undefined;
}
