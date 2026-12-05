// Copied from the Worker's channels/format.ts unchanged.
// A bot's Markdown reply, as chat apps show it: split into messages without cutting a code block, a link or a word,
// then turned into Telegram's HTML or Slack's mrkdwn, so bold, code and links arrive as such instead of as asterisks.

const FENCE = /^```/;

/**
 * Splits `text` into pieces of at most `limit` characters, in order: at a blank line, else a line break, else a space.
 * A cut inside a fenced code block closes the fence and opens it again in the next piece; a Markdown link is never cut.
 */
export function splitMarkdown(text: string, limit: number): string[] {
	const out: string[] = [];
	let rest = text.trim();
	let reopen = "";
	while (rest.length > 0) {
		rest = reopen + rest;
		if (rest.length <= limit) {
			out.push(rest);
			break;
		}
		// Room for a closing fence when the cut lands inside a code block.
		const room = limit - 4;
		let cut = -1;
		for (const separator of ["\n\n", "\n", " "]) {
			let at = rest.lastIndexOf(separator, room);
			// Never inside a link: step back before an unclosed [text](url).
			while (at > room / 4 && /\[[^\]\n]*(?:\]\([^)\s]*)?$/.test(rest.slice(0, at)))
				at = rest.lastIndexOf(separator, at - 1);
			if (at > room / 4) {
				cut = at;
				break;
			}
		}
		if (cut < 0) cut = room;
		let piece = rest.slice(0, cut).trimEnd();
		rest = rest.slice(cut).replace(/^\s+/, "");
		// An odd number of fences means a code block is still open at the cut.
		const fences = piece.split("\n").filter((line) => FENCE.test(line));
		if (fences.length % 2 === 1) {
			piece += "\n```";
			reopen = `${fences.at(-1)!.trim()}\n`;
		} else reopen = "";
		out.push(piece);
	}
	return out;
}

const escapeHtml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Code blocks and spans out of the way of the inline rules, as numbered placeholders. */
function shelter(markdown: string, block: (lang: string, code: string) => string, span: (code: string) => string) {
	const kept: string[] = [];
	const keep = (value: string) => `\u0000${kept.push(value) - 1}\u0000`;
	const text = markdown
		.replace(/```([\w+-]*)\n?([\s\S]*?)```/g, (_match, lang: string, code: string) =>
			keep(block(lang, code.replace(/\n$/, ""))),
		)
		.replace(/`([^`\n]+)`/g, (_match, code: string) => keep(span(code)));
	return {
		text,
		restore: (out: string) => out.replace(/\u0000(\d+)\u0000/g, (_match, index: string) => kept[Number(index)]!),
	};
}

/** Markdown as Telegram's HTML parse mode reads it. */
export function toTelegramHtml(markdown: string): string {
	const { text, restore } = shelter(
		markdown,
		(lang, code) =>
			lang
				? `<pre><code class="language-${escapeHtml(lang)}">${escapeHtml(code)}</code></pre>`
				: `<pre>${escapeHtml(code)}</pre>`,
		(code) => `<code>${escapeHtml(code)}</code>`,
	);
	const html = escapeHtml(text)
		.replace(
			/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g,
			(_match, label: string, url: string) => `<a href="${url.replace(/"/g, "&quot;")}">${label}</a>`,
		)
		.replace(/^#{1,6}\s+(.+)$/gm, "<b>$1</b>")
		.replace(
			/\*\*([^*\n]+)\*\*|__([^_\n]+)__/g,
			(_match, a: string | undefined, b: string | undefined) => `<b>${a ?? b}</b>`,
		)
		.replace(/(^|[^\w*])\*([^*\n]+)\*(?!\w)/g, "$1<i>$2</i>")
		.replace(/~~([^~\n]+)~~/g, "<s>$1</s>")
		.replace(/^(\s*)[-*]\s+/gm, "$1• ");
	return restore(html);
}

/** Markdown as Slack's mrkdwn reads it. */
export function toSlackMrkdwn(markdown: string): string {
	const { text, restore } = shelter(
		markdown,
		(_lang, code) => `\`\`\`${code}\`\`\``,
		(code) => `\`${code}\``,
	);
	const out = text
		// Slack reads &, < and > as its own control characters.
		.replace(/&/g, "&amp;")
		.replace(/<(?!https?:)/g, "&lt;")
		.replace(/(?<!https?:[^\s]*)>/g, "&gt;")
		.replace(
			/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g,
			(_match, label: string, url: string) => `<${url}|${label.replace(/\|/g, "/")}>`,
		)
		// A heading is bold: written as Markdown bold here, so the italic rule below leaves it alone.
		.replace(/^#{1,6}\s+(.+)$/gm, (_match, heading: string) => `**${heading.replaceAll("**", "")}**`)
		.replace(/(^|[^\w*])\*([^*\n]+)\*(?!\w)/g, "$1_$2_")
		.replace(
			/\*\*([^*\n]+)\*\*|__([^_\n]+)__/g,
			(_match, a: string | undefined, b: string | undefined) => `*${a ?? b}*`,
		)
		.replace(/~~([^~\n]+)~~/g, "~$1~")
		.replace(/^(\s*)[-*]\s+/gm, "$1• ");
	return restore(out);
}

/**
 * A message led by the name of the bot speaking ("**Ada:** ..."), for chats shared by the account's bots. A message
 * starting with a block (a heading, list, quote or code) keeps it on its own line under the name.
 */
export function speakerLine(name: string, markdown: string): string {
	if (!markdown.trim()) return markdown;
	const block = /^\s*(?:#|```|[-*+] |\d+[.)] |>|\|)/.test(markdown);
	return `**${name}:**${block ? "\n" : " "}${markdown.trimStart()}`;
}
