// The routine editor's cost note for a file or command watch: each check keeps the computer up for its idle time.
import { SELF } from "cloudflare:test";
import { expect, it } from "vitest";
import { computerHoursPerDay } from "../src/routines/watch.ts";
import { sessionCookie } from "./helpers.ts";

const watch = (target: "connector" | "file" | "command", everyMinutes: number) => ({ kind: "watch" as const, target, source: "~/shared", everyMinutes, postNoChanges: false });

it("counts a computer watch at its idle time per wake, at most hourly while the computer sleeps", () => {
	// Hourly: 24 wakes of 10 minutes = 4 hours a day, 120 a month (the editor said 60).
	expect(computerHoursPerDay(watch("file", 60))).toBe(4);
	// Every 5 minutes still wakes a sleeping computer at most hourly.
	expect(computerHoursPerDay(watch("command", 5))).toBe(4);
	expect(computerHoursPerDay(watch("file", 24 * 60))).toBe(0.2);
	expect(computerHoursPerDay(watch("connector", 5))).toBe(0);
});

it("shows the editor the same figure", async () => {
	const response = await SELF.fetch("https://bots.knightcode.dev/api/routines/estimate", {
		method: "POST",
		headers: { origin: "https://bots.knightcode.dev", cookie: await sessionCookie(), "content-type": "application/json" },
		body: JSON.stringify({ trigger: watch("file", 60) }),
	});
	expect(await response.json()).toEqual({ computerHoursPerMonth: 120 });
});
