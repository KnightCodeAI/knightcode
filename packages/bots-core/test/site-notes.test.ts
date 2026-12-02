// Site notes come back when the bot opens the site: the browser tools put the bot's notes about a site above the
// page the first time it lands there, and again only after a while; a site with no notes adds nothing.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type BrowserResult,
	type ComputerAccess,
	computerTools,
	SITE_NOTES_AGAIN_MS,
} from "../src/computers/browser-tools.ts";
import { siteOf } from "../src/memory/notes.ts";

const said = (result: unknown) => (result as { output: { text: string }[] }).output.map((part) => part.text).join("");

function browser(notes: Record<string, string[]>) {
	const asked: string[] = [];
	let at = "about:blank";
	const computer: ComputerAccess = {
		browser: async (request): Promise<BrowserResult> => {
			if (request.action === "navigate") at = request.url;
			if (request.action === "act" && request.ref === "7") at = "https://docs.example.com/start";
			return { url: at, title: "Page", snapshot: "Elements:\n[7] link" };
		},
		desktop: async () => ({}),
		fillLogin: async () => ({}),
		showScreen: async () => "screen.png",
		siteNotes: async (url) => {
			asked.push(url);
			return notes[siteOf(url) ?? ""] ?? [];
		},
	};
	const tools = computerTools(computer);
	const call = async (name: string, args: Record<string, unknown>) =>
		said(
			await tools.find((tool) => tool.name === name)!.execute(args as never, undefined as never, undefined as never),
		);
	return { call, asked };
}

describe("site notes in the browser", () => {
	afterEach(() => vi.useRealTimers());

	it("puts the notes above the page the first time the bot lands on the site, and again only after a while", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const { call } = browser({ "shop.example.com": ["Checkout is under the cart icon."] });
		const first = await call("browser_navigate", { url: "https://www.shop.example.com/" });
		expect(first).toMatch(
			/^Your notes about shop\.example\.com \(site_note corrects them\):\n- Checkout is under the cart icon\.\n\nURL: /,
		);
		expect(await call("browser_navigate", { url: "https://shop.example.com/cart" })).toMatch(/^URL: /);
		vi.setSystemTime(Date.now() + SITE_NOTES_AGAIN_MS + 1);
		expect(await call("browser_navigate", { url: "https://shop.example.com/" })).toMatch(
			/^Your notes about shop\.example\.com/,
		);
	});

	it("tells them when a click lands on a noted site, and adds nothing for a site without notes", async () => {
		const { call, asked } = browser({ "docs.example.com": ["Search is the slash key."] });
		expect(await call("browser_navigate", { url: "https://plain.example.org/" })).toMatch(
			/^URL: https:\/\/plain\.example\.org/,
		);
		expect(await call("browser_act", { ref: "7", do: "click" })).toMatch(/^Your notes about docs\.example\.com/);
		expect(asked).toEqual(["https://plain.example.org/", "https://docs.example.com/start"]);
	});
});

describe("siteOf", () => {
	it("keeps a site as its lowercase host without www, from an address or a bare host", () => {
		expect(siteOf("https://WWW.GitHub.com/org/repo?tab=1")).toBe("github.com");
		expect(siteOf("docs.example.com")).toBe("docs.example.com");
		expect(siteOf("http://localhost:5190/x")).toBe("localhost");
		expect(siteOf("not a site")).toBeUndefined();
		expect(siteOf("")).toBeUndefined();
	});
});
