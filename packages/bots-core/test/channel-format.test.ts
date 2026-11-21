// Copied from apps/bots/test/channel-format.test.ts unchanged apart from this line (phase 8 deletes the original).
// Replies in chat apps: split in order without cutting a code block, link or word, with formatting each app shows.
import { expect, it } from "vitest";
import { splitMarkdown, toSlackMrkdwn, toTelegramHtml } from "../src/channels/format.ts";

it("splits long replies in order at paragraph breaks, never inside a link or word", () => {
	const paragraphs = Array.from(
		{ length: 12 },
		(_, i) => `Paragraph ${i} ${"word ".repeat(60).trim()} [docs ${i}](https://example.com/docs/${i}).`,
	);
	const pieces = splitMarkdown(paragraphs.join("\n\n"), 1_000);
	expect(pieces.length).toBeGreaterThan(1);
	for (const piece of pieces) expect(piece.length).toBeLessThanOrEqual(1_000);
	expect(pieces.join("\n\n")).toBe(paragraphs.join("\n\n"));
	// One long paragraph: cut at spaces, links whole.
	const long = Array.from(
		{ length: 80 },
		(_, i) => `see [link number ${i}](https://example.com/a/very/long/path/${i})`,
	).join(" ");
	for (const piece of splitMarkdown(long, 500)) {
		expect(piece.length).toBeLessThanOrEqual(500);
		expect(piece.match(/\[/g)?.length).toBe(piece.match(/\)/g)?.length);
	}
});

it("closes a code block at a cut and opens it again in the next message", () => {
	const code = Array.from({ length: 60 }, (_, i) => `const line${i} = ${i};`).join("\n");
	const pieces = splitMarkdown(`Here:\n\n\`\`\`ts\n${code}\n\`\`\`\n\nDone.`, 600);
	expect(pieces.length).toBeGreaterThan(1);
	for (const piece of pieces) expect((piece.match(/^```/gm) ?? []).length % 2).toBe(0);
	expect(pieces[1]).toMatch(/^```ts\n/);
});

it("turns Markdown into Telegram HTML, escaping the rest", () => {
	expect(
		toTelegramHtml(
			"## Plan\n**Bold** and *it* with `a<b>` and [the docs](https://x.dev/a?b=1&c=2)\n- one\n```py\nif a < b: pass\n```",
		),
	).toBe(
		'<b>Plan</b>\n<b>Bold</b> and <i>it</i> with <code>a&lt;b&gt;</code> and <a href="https://x.dev/a?b=1&amp;c=2">the docs</a>\n• one\n<pre><code class="language-py">if a &lt; b: pass</code></pre>',
	);
	expect(toTelegramHtml("5 < 6 & snake_case_name * stays")).toBe("5 &lt; 6 &amp; snake_case_name * stays");
});

it("turns Markdown into Slack mrkdwn", () => {
	expect(toSlackMrkdwn("**Bold**, *it*, ~~gone~~, [docs](https://x.dev) and `x*y` & <tag>")).toBe(
		"*Bold*, _it_, ~gone~, <https://x.dev|docs> and `x*y` &amp; &lt;tag&gt;",
	);
	// Headings are bold, not italic, also when the heading itself was written bold.
	expect(toSlackMrkdwn("### 1. Choose a spot\n## **Water**\ntext")).toBe("*1. Choose a spot*\n*Water*\ntext");
});
