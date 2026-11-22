// The inbox, the pure parts: the catch-up after time away and the push a notice becomes. From the Worker's
// inbox.test.ts (its catch-up case), unchanged apart from the imports, and the preview rules of push.test.ts; storing
// and sending are in apps/bots-api/test/inbox.test.ts.
import { expect, it } from "vitest";
import { AWAY_MS, catchUp } from "../src/inbox/catch-up.ts";
import { pushFor } from "../src/inbox/presence.ts";

it("writes no catch-up when nothing happened, and one after four hours away when something did", async () => {
	let calls = 0;
	const helper = async () => {
		calls++;
		return "Two reports finished; one approval waits.";
	};
	const now = Date.UTC(2026, 10, 2, 18);
	const nothing = { finished: [], waiting: [], failed: [] };
	expect(await catchUp({ lastActivityAt: now - 5 * 60 * 60_000, now, events: nothing, helper })).toBeUndefined();
	const events = {
		finished: [{ botId: "b1", title: "Weekly report" }],
		waiting: [{ botId: "b2", title: "Approve the email" }],
		failed: [],
	};
	expect(await catchUp({ lastActivityAt: now - AWAY_MS + 60_000, now, events, helper })).toBeUndefined();
	expect(calls).toBe(0);
	const summary = await catchUp({ lastActivityAt: now - AWAY_MS - 1, now, events, helper });
	expect(summary).toMatchObject({
		summary: "Two reports finished; one approval waits.",
		finished: events.finished,
		waiting: events.waiting,
	});
	expect(calls).toBe(1);
});

it("pushes only what the bot's setting allows, with no more of the message than the preview the owner allowed", () => {
	const notice = {
		botId: "b1",
		botName: "Scout",
		kind: "finish" as const,
		level: "finish" as const,
		text: "Done. I compared the three quotes; the account number is 12345678",
	};
	expect(pushFor({ ...notice, level: "never" }, true)).toBeUndefined();
	expect(pushFor({ ...notice, level: "input" }, true)).toBeUndefined();
	expect(pushFor({ ...notice, level: "input", kind: "input" }, false)).toEqual({
		title: "Scout",
		body: "Needs your input",
		path: "/bots/b1",
		tag: "b1",
	});
	expect(pushFor(notice, false)).toEqual({ title: "Scout", body: "Finished", path: "/bots/b1", tag: "b1" });
	const shown = pushFor({ ...notice, text: `${notice.text} ${"and more ".repeat(20)}` }, true)!.body!;
	expect(shown.length).toBeLessThanOrEqual(80);
	expect(shown.startsWith("Done. I compared the three quotes")).toBe(true);
});
