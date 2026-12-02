// A routine's schedule in plain words on its calendar card, and how the calendar colours and groups routines.
import { describe, expect, it } from "vitest";
import { byRoutine, routineColor, slotState } from "../src/routines/RoutineCalendar.tsx";
import { cronWords, triggerWords } from "../src/routines/schedule-words.ts";

const at = (hour: number, minute = 0) =>
	new Date(2000, 0, 1, hour, minute).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

describe("schedule words", () => {
	it("says the common cron shapes plainly", () => {
		expect(cronWords("0 9 * * *")).toBe(`Every day at ${at(9)}`);
		expect(cronWords("0 8 * * 1-5")).toBe(`Weekdays at ${at(8)}`);
		expect(cronWords("0 10 * * 0,6")).toBe(`Weekends at ${at(10)}`);
		expect(cronWords("30 13 * * 5,1,3")).toBe(`Mondays, Wednesdays and Fridays at ${at(13, 30)}`);
		expect(cronWords("0 16 * * 5")).toBe(`Fridays at ${at(16)}`);
		expect(cronWords("0 * * * *")).toBe("Every hour");
		expect(cronWords("15 * * * *")).toBe("Every hour at :15");
		expect(cronWords("*/10 * * * *")).toBe("Every 10 minutes");
		expect(cronWords("0 9 1 * *")).toBe(`Monthly on the 1st at ${at(9)}`);
		expect(cronWords("0 9 22 * *")).toBe(`Monthly on the 22nd at ${at(9)}`);
		expect(cronWords("0 9 * 1 *")).toBeUndefined();
		expect(cronWords("nonsense")).toBeUndefined();
	});

	it("names another time zone, says a custom schedule as its cron, and an event trigger by what it waits for", () => {
		expect(triggerWords({ kind: "schedule", cron: "0 9 * * *", timeZone: "Asia/Tokyo" }, "Europe/London")).toBe(
			`Every day at ${at(9)} (Asia/Tokyo)`,
		);
		expect(triggerWords({ kind: "schedule", cron: "0 9 * * *", timeZone: "Europe/London" }, "Europe/London")).toBe(
			`Every day at ${at(9)}`,
		);
		expect(triggerWords({ kind: "schedule", cron: "0 9 * 1 *", timeZone: "UTC" }, "UTC")).toBe(
			"Custom schedule: 0 9 * 1 *",
		);
		expect(triggerWords({ kind: "webhook" } as never)).toBe("When its webhook is called");
	});
});

describe("calendar colours and groups", () => {
	it("uses a routine's own colour, or one from its place for a routine saved before colours", () => {
		expect(routineColor({ id: "a", color: "teal" }, ["a"])).toBe("teal");
		expect(routineColor({ id: "b" }, ["a", "b"])).toBe("orange");
		expect(routineColor(undefined, [])).toBe("blue");
	});

	it("groups a day's runs by routine in the order they first run, and counts a running run as to come", () => {
		const slot = (routineId: string, at: number) => ({ key: `${routineId}${at}`, routineId, botId: "b", at });
		expect(
			byRoutine([slot("x", 1), slot("y", 2), slot("x", 3)]).map((group) => [group.routineId, group.slots.length]),
		).toEqual([
			["x", 2],
			["y", 1],
		]);
		expect(slotState({ done: { status: "running" } as never })).toBe("next");
		expect(slotState({ done: { status: "failed" } as never })).toBe("failed");
		expect(slotState({ done: { status: "succeeded" } as never })).toBe("done");
		expect(slotState({})).toBe("next");
	});
});
