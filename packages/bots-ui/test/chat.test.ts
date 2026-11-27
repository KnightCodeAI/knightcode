import { afterEach, describe, expect, it, vi } from "vitest";
import { findTrigger } from "../src/chat/Composer.tsx";
import { isAllowed } from "../src/chat/McpAppFrame.tsx";
import { parseChartSpec } from "../src/chat/rich/Chart.tsx";

describe("isAllowed", () => {
	afterEach(() => vi.unstubAllGlobals());
	it("allows a panel on another https origin, never the app's own", () => {
		vi.stubGlobal("location", { origin: "https://app.example" });
		expect(isAllowed("https://sandbox-app.example/panel/t")).toBe(true);
		expect(isAllowed("https://app.example/panel/t")).toBe(false);
		expect(isAllowed("http://sandbox-app.example/panel/t")).toBe(false);
		expect(isAllowed("not a url")).toBe(false);
	});
});

describe("findTrigger", () => {
	it("finds an @ mention at the caret and a / skill only at the start", () => {
		expect(findTrigger("hi @in", 6)).toEqual({ char: "@", start: 3, query: "in" });
		expect(findTrigger("@", 1)).toEqual({ char: "@", start: 0, query: "" });
		expect(findTrigger("mail@example", 12)).toBeUndefined();
		expect(findTrigger("/rev", 4)).toEqual({ char: "/", start: 0, query: "rev" });
		expect(findTrigger("a /rev", 6)).toEqual({ char: "/", start: 2, query: "rev" });
		expect(findTrigger("see https://x.dev/a", 19)).toBeUndefined();
		expect(findTrigger("a/rev", 5)).toBeUndefined();
	});
});

describe("parseChartSpec", () => {
	it("accepts a well-formed spec and rejects anything else", () => {
		expect(parseChartSpec('{"kind":"bar","labels":["a"],"series":[{"name":"s","values":[1]}]}')).toEqual({
			kind: "bar",
			title: undefined,
			labels: ["a"],
			series: [{ name: "s", values: [1] }],
		});
		expect(parseChartSpec('{"kind":"script","labels":[],"series":[]}')).toBeUndefined();
		expect(parseChartSpec('{"kind":"line","labels":["a"],"series":[{"name":"s","values":["1"]}]}')).toBeUndefined();
		expect(parseChartSpec("not json")).toBeUndefined();
	});
});

it("names a mail app's read by the app, and only a send as sending an email", async () => {
	const { kindOf } = await import("../src/chat/cards/ApprovalCard.tsx");
	expect(kindOf("gmail.GMAIL_FETCH_EMAILS")).toMatchObject({ label: "Gmail", verb: "use Gmail" });
	expect(kindOf("gmail.GMAIL_SEND_EMAIL")).toMatchObject({ label: "Email", verb: "send an email" });
	expect(kindOf("email.send")).toMatchObject({ verb: "send an email" });
	// A bot asking for an app, or to add a server, is asked about plainly, never "use Let Ada use Gmail".
	expect(kindOf("bot.use_app", "Let Ada use Gmail")).toMatchObject({ verb: "use one of your apps" });
	expect(kindOf("bot.add_server", "Add the MCP server DeepWiki (mcp.deepwiki.com)")).toMatchObject({
		verb: "add an MCP server",
	});
	// The app's own name from the action's title, not its id.
	expect(kindOf("t-context7.query-docs", "T-Context7: query-docs")).toMatchObject({
		label: "T-Context7",
		verb: "use T-Context7",
	});
});

it("says on the card why the action waits: Auto-Review's reason, outside text, a purchase, or the mode", async () => {
	const { whyText } = await import("../src/chat/cards/ApprovalCard.tsx");
	const card = (extra: object) =>
		({
			id: "apr_1",
			botId: "b",
			digest: "d",
			action: { tool: "gmail.GMAIL_SEND_EMAIL", title: "Gmail: Send email" },
			expiresAt: 0,
			state: "pending",
			...extra,
		}) as never;
	expect(whyText(card({ why: { kind: "review", reason: "Nobody named this recipient." } }))).toEqual({
		text: "Auto-Review: Nobody named this recipient.",
		long: true,
	});
	expect(whyText(card({ why: { kind: "review" } })).text).toBe("Auto-Review wasn't sure");
	expect(whyText(card({ why: { kind: "outside" } })).text).toMatch(/read a page, an email/);
	expect(whyText(card({ why: { kind: "always" } })).text).toBe("This action always asks you");
	expect(whyText(card({ why: { kind: "app" } })).text).toBe("This app's settings ask before this tool");
	expect(whyText(card({ why: { kind: "list" } })).text).toBe("It is on your Always ask list");
	expect(whyText(card({ why: { kind: "rule", reason: "Ask before emailing outside Acme." } }))).toEqual({
		text: "Your rules: Ask before emailing outside Acme.",
		long: true,
	});
	// A purchase says so whatever else asked; a card from before reasons were kept reads as it always did.
	expect(
		whyText(
			card({ action: { tool: "buy", title: "Buy", spend: { merchant: "m", amount: 1, currency: "USD", item: "i" } } }),
		).text,
	).toBe("Purchases always need you");
	expect(whyText(card({})).text).toBe("Ask before changes");
});

it("says what became of an allowed action: done, sending, failed, or may have run", async () => {
	const { outcomeText, summaryOf } = await import("../src/chat/cards/ApprovalCard.tsx");
	const card = (extra: object) =>
		({
			id: "a",
			botId: "b",
			digest: "d",
			action: { tool: "t", title: "T" },
			expiresAt: 0,
			state: "allowed",
			...extra,
		}) as never;
	expect(summaryOf(card({ outcome: "unknown" }))).toBe("May have run");
	expect(outcomeText(card({ outcome: "unknown" }), "Ava")).toMatch(/may have run\. Check before asking again/);
	expect(outcomeText(card({ outcome: "failed" }), "Ava")).toBe("It could not be done");
	expect(outcomeText(card({ outcome: "done" }), "Ava")).toBe("Ava went ahead");
	expect(outcomeText(card({}), "Ava")).toBe("Ava went ahead");
	expect(summaryOf(card({ state: "denied" }))).toBe("Denied");
	expect(outcomeText(card({ state: "denied" }), "Ava")).toBe("Ava won't do this");
});

it("previews only a bare link: a labelled one already shows inline with its icon", async () => {
	const { firstLink } = await import("../src/chat/LinkPreview.tsx");
	expect(
		firstLink("Latest is v1.4.4: [Bun releases](https://github.com/oven-sh/bun/releases/latest)."),
	).toBeUndefined();
	expect(firstLink("See [docs](https://a.dev/x) and https://b.dev/y")).toBe("https://b.dev/y");
	expect(firstLink("Read https://bun.sh/blog for more")).toBe("https://bun.sh/blog");
});
