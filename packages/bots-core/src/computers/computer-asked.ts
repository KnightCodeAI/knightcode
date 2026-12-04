// When the owner asks a bot to do something on its computer ("use your computer and tell me…", "open it in your
// browser"), the bot does it there: its quick web tools would answer without the computer, which is not what was asked.
// So while the latest message asks for the computer, web_fetch and web_search answer with where to do it instead.

/** The owner asking for the computer, its browser or its screen; "don't use your browser" is not asking. */
const ASKS =
	/\b(?:use|using|with|on|in|via|through|from|open\w*(?:\s+\S+){0,3}\s+(?:in|on|with))\s+(?:your|the|ur)\s+(?:own\s+)?(?:computer|browser|desktop|screen|chrome|machine|pc)\b/i;
const NOT = /\b(?:don'?t|do not|no need to|never|without|instead of|not)\b(?:\s+\S+){0,2}\s*$/i;

/** Whether `text` asks the bot to work on its computer (its browser, desktop or screen). */
export function asksForComputer(text: string): boolean {
	const found = ASKS.exec(text);
	if (!found) return false;
	return !NOT.test(text.slice(Math.max(0, found.index - 40), found.index));
}

/** The text of the latest user message among a request's messages (the owner's words, a routine's or a bot's). */
export function latestUserText(messages: readonly { role: string; content?: unknown }[]): string {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (message.role !== "user") continue;
		if (typeof message.content === "string") return message.content;
		const blocks = Array.isArray(message.content) ? (message.content as { type?: string; text?: string }[]) : [];
		return blocks
			.filter((block) => block.type === "text")
			.map((block) => block.text ?? "")
			.join("\n");
	}
	return "";
}

/** The quick web tools that answer without the computer. */
export const QUICK_WEB_TOOLS: ReadonlySet<string> = new Set(["web_fetch", "web_search"]);

/** What web_fetch or web_search answers while the owner asks for the computer. */
export function onComputerText(tool: string, args: unknown): string {
	const { url, query } = (args ?? {}) as { url?: unknown; query?: unknown };
	const where =
		tool === "web_search" && typeof query === "string"
			? `search there: browser_navigate to https://duckduckgo.com/?q=${encodeURIComponent(query)}`
			: typeof url === "string"
				? `open ${url} with browser_navigate`
				: "open the page with browser_navigate";
	return `Not run: the owner asked you to do this on your computer. Use your browser instead: ${where}, which shows you the page's text. Then show_screen what you found.`;
}
