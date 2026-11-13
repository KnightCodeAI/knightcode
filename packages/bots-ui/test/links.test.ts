import { describe, expect, it } from "vitest";
import { namedLinkHost } from "../src/chat/rich/Markdown.tsx";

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
