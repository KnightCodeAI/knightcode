// The routines calendar feed: each scheduled run of the next 30 days as an iCalendar event at the scheduler's time,
// named by routine and bot only, with text escaped and long lines folded as calendar apps expect.
import type { Routine } from "@knightcode/bots-protocol";
import { describe, expect, it } from "vitest";
import { routineFeed } from "../src/routines/feed.ts";

const routine = (fields: Partial<Routine>): Routine =>
	({
		id: "rt_1",
		botId: "scout",
		name: "Morning digest",
		prompt: "Summarise my private inbox.",
		triggers: [{ kind: "schedule", cron: "0 9 * * *", timeZone: "UTC" }],
		grant: { actions: [], targets: [], limits: {} },
		active: true,
		updatedAt: 0,
		...fields,
	}) as Routine;

describe("routineFeed", () => {
	const now = Date.UTC(2026, 0, 5, 10, 0);
	const feed = (routines: Routine[]) =>
		routineFeed({ routines, botNames: new Map([["scout", "Scout"]]), origin: "https://bots.example.com", now });

	it("lists each run of the next 30 days at its time, with the routine and bot names and a link, never the prompt", () => {
		const ics = feed([routine({})]);
		expect(ics.startsWith("BEGIN:VCALENDAR\r\nVERSION:2.0\r\n")).toBe(true);
		expect(ics.endsWith("END:VCALENDAR\r\n")).toBe(true);
		const starts = [...ics.matchAll(/DTSTART:(\d{8}T\d{6}Z)/g)].map((match) => match[1]);
		expect(starts[0]).toBe("20260106T090000Z");
		expect(starts).toHaveLength(30);
		expect(ics).toContain("SUMMARY:Morning digest (Scout)");
		expect(ics).toContain(`UID:rt_1-${Date.UTC(2026, 0, 6, 9)}@bots.example.com`);
		expect(ics).toContain("URL:https://bots.example.com/bots/scout/routines/rt_1");
		expect(ics).not.toContain("private inbox");
	});

	it("leaves out paused routines, runs after an end date, and routines with only event triggers", () => {
		const ics = feed([
			routine({ id: "rt_off", active: false }),
			routine({ id: "rt_end", endsAt: Date.UTC(2026, 0, 8) }),
			routine({ id: "rt_hook", triggers: [{ kind: "webhook", id: "wh_1" }] }),
		]);
		expect(ics).not.toContain("rt_off");
		expect(ics).not.toContain("rt_hook");
		expect([...ics.matchAll(/UID:rt_end-/g)]).toHaveLength(2);
	});

	it("escapes commas, semicolons and backslashes, and folds lines over 75 octets", () => {
		const ics = feed([routine({ name: "Rent, bills; and a\\b check that has a rather long name to fold here" })]);
		expect(ics).toContain("SUMMARY:Rent\\, bills\\; and a\\\\b check");
		for (const line of ics.split("\r\n")) expect(new TextEncoder().encode(line).length).toBeLessThanOrEqual(75);
		// A folded line goes on after CRLF and one space.
		expect(ics).toMatch(/\r\n [^\r\n]/);
	});
});
