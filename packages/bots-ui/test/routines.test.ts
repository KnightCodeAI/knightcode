import { describe, expect, it } from "vitest";
import { dayState, monthCells, monthStart } from "../src/routines/RoutineCalendar.tsx";
import { runDuration } from "../src/routines/RunHistory.tsx";
import { TRIGGER_KINDS } from "../src/routines/TriggerPicker.tsx";

describe("routines", () => {
	it("offers all seven trigger kinds, each starting as its own kind", () => {
		expect(TRIGGER_KINDS.map((k) => k.kind)).toEqual([
			"schedule",
			"github",
			"slack",
			"email",
			"composio",
			"webhook",
			"watch",
		]);
		for (const k of TRIGGER_KINDS) expect(k.start().kind).toBe(k.kind);
	});
	it("formats run durations in seconds, minutes and hours", () => {
		expect(runDuration({ startedAt: 0, endedAt: 42_000 })).toBe("42s");
		expect(runDuration({ startedAt: 0, endedAt: 250_000 })).toBe("4m 10s");
		expect(runDuration({ startedAt: 0, endedAt: 3_720_000 })).toBe("1h 2m");
		expect(runDuration({ startedAt: 0 }, 5_000)).toBe("5s");
	});
});

describe("the routines calendar", () => {
	it("lays every month out in six weeks from Monday, so the grid keeps its height, with blanks around the month", () => {
		const cells = monthCells(monthStart(new Date(2026, 11, 15).getTime()));
		// December 2026 starts on a Tuesday and has 31 days: one blank before, ten after.
		expect(cells).toHaveLength(42);
		expect(cells[0]).toBeUndefined();
		expect(new Date(cells[1]!).getDate()).toBe(1);
		expect(new Date(cells[31]!).getDate()).toBe(31);
		expect(cells.slice(32).every((cell) => cell === undefined)).toBe(true);
		// February 2027 starts on a Monday and needs only four weeks; it still takes six rows.
		const february = monthCells(monthStart(new Date(2027, 1, 10).getTime()));
		expect(february).toHaveLength(42);
		expect(february.filter((cell) => cell !== undefined)).toHaveLength(28);
		// November 2026 starts on a Sunday and needs all six.
		expect(monthCells(monthStart(new Date(2026, 10, 3).getTime())).filter((cell) => cell !== undefined)).toHaveLength(
			30,
		);
	});

	it("dots a day red when a run failed, teal while runs are to come, and green when all ran", () => {
		const ran = { done: { status: "completed" } } as never;
		const failed = { done: { status: "failed" } } as never;
		expect(dayState([])).toBeUndefined();
		expect(dayState([ran, {}])).toBe("next");
		expect(dayState([ran, failed, {}])).toBe("failed");
		expect(dayState([ran, ran])).toBe("done");
	});
});
