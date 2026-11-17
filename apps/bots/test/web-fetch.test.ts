// web_fetch text: the declared charset, no HTML comments, JSON kept as JSON, and no half surrogate pairs at the cut.
import { expect, it } from "vitest";
import { clip, decodeBody, htmlToText, searchResults } from "../src/tools/web-fetch.ts";

it("reports the search engine's bot check as an error, not as no results", () => {
	const challenge = '<html><div class="anomaly-modal__title">Unfortunately, bots use DuckDuckGo too.</div></html>';
	expect(() => searchResults(challenge)).toThrow(/Web search is unavailable/);
	expect(searchResults("<html><p>No results.</p></html>")).toEqual([]);
	const page = '<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fbun.sh%2F">Bun</a><a class="result__snippet">Fast</a>';
	expect(searchResults(page)).toEqual([{ title: "Bun", url: "https://bun.sh/", snippet: "Fast" }]);
});

it("decodes the charset the page declares", () => {
	// "café" in windows-1252.
	const latin = new Uint8Array([0x63, 0x61, 0x66, 0xe9]);
	expect(decodeBody(latin, "text/html; charset=windows-1252")).toBe("café");
	const meta = new Uint8Array([...new TextEncoder().encode('<meta charset="iso-8859-1"><p>'), 0xe9, ...new TextEncoder().encode("</p>")]);
	expect(decodeBody(meta, "text/html")).toContain("<p>é</p>");
	expect(decodeBody(new TextEncoder().encode("naïve"), "text/plain")).toBe("naïve");
	// An unknown label falls back to UTF-8.
	expect(decodeBody(new TextEncoder().encode("ok"), "text/plain; charset=made-up")).toBe("ok");
});

it("drops HTML comments, even ones holding tags", () => {
	expect(htmlToText("<p>Shown</p><!-- <p>hidden</p> secret note -->\n<p>Also shown</p><!-- unclosed")).toBe("Shown\n\nAlso shown");
});

it("never cuts a surrogate pair in half", () => {
	const text = `${"a".repeat(9)}😀tail`;
	const cut = clip(text, 10);
	expect(cut.startsWith("a".repeat(9))).toBe(true);
	expect(cut).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
	expect(clip("short", 10)).toBe("short");
});
