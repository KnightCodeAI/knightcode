import { describe, expect, it } from "vitest";
import { namedLinkHost } from "../src/chat/rich/Markdown.tsx";
import { linkWarnings } from "../src/shell/LinkGuard.tsx";

describe("namedLinkHost", () => {
	it("gives the host of a web link named in words", () => {
		expect(namedLinkHost("https://mitchellh.com/writing/libghostty-1-0", "Libghostty 1.0")).toBe("mitchellh.com");
	});
	it("leaves bare URLs and other schemes alone", () => {
		expect(namedLinkHost("https://news.ycombinator.com", "https://news.ycombinator.com")).toBeUndefined();
		expect(namedLinkHost("https://news.ycombinator.com/", "news.ycombinator.com")).toBeUndefined();
		expect(namedLinkHost("mailto:jo@example.com", "Jo")).toBeUndefined();
	});
});

describe("linkWarnings", () => {
	it("says nothing about a plain HTTPS link", () => {
		expect(linkWarnings(new URL("https://example.com/pricing"))).toEqual([]);
	});
	it("names a fake site before @, look-alike letters and plain HTTP, in that order", () => {
		const warnings = linkWarnings(new URL("http://google.com@gооgle.com/login"));
		expect(warnings).toHaveLength(3);
		expect(warnings[0]).toContain("opens xn--");
		expect(warnings[1]).toContain("other alphabets");
		expect(warnings[2]).toContain("Not secure");
	});
});
