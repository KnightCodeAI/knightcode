// The pace mark on usage bars: the share of the period gone, and the day use at its rate so far would run out, given
// only with a tenth of the period gone and only when that is before the period ends.
import { describe, expect, it } from "vitest";
import { capPeriod, paceOf, utcMonth } from "../src/usage/pace.ts";

const DAY = 24 * 60 * 60 * 1000;

describe("paceOf", () => {
	const start = Date.UTC(2026, 11, 1);
	const end = start + 30 * DAY;

	it("marks the share of the period gone", () => {
		expect(paceOf({ start, end, now: start + 15 * DAY, used: 1, total: 10 }).percent).toBe(50);
		expect(paceOf({ start, end, now: start - DAY, used: 0, total: 10 }).percent).toBe(0);
		expect(paceOf({ start, end, now: end + DAY, used: 0, total: 10 }).percent).toBe(100);
	});

	it("says when use ahead of pace runs out, and nothing when it is behind, too early to tell, or already out", () => {
		// 6 of 10 used a third of the way through: out at half way.
		expect(paceOf({ start, end, now: start + 10 * DAY, used: 6, total: 10 }).runsOutAt).toBe(
			start + 10 * DAY * (10 / 6),
		);
		expect(paceOf({ start, end, now: start + 10 * DAY, used: 2, total: 10 }).runsOutAt).toBeUndefined();
		expect(paceOf({ start, end, now: start + DAY, used: 9, total: 10 }).runsOutAt).toBeUndefined();
		expect(paceOf({ start, end, now: start + 10 * DAY, used: 10, total: 10 }).runsOutAt).toBeUndefined();
		expect(paceOf({ start, end, now: start + 10 * DAY, used: 5, total: 0 }).runsOutAt).toBeUndefined();
	});
});

describe("periods", () => {
	it("are the UTC month for computer hours, and the day or month before a cap's reset", () => {
		expect(utcMonth(Date.UTC(2026, 11, 2, 13))).toEqual({ start: Date.UTC(2026, 11, 1), end: Date.UTC(2027, 0, 1) });
		const reset = Date.UTC(2026, 11, 3);
		expect(capPeriod("day", reset)).toEqual({ start: reset - DAY, end: reset });
		const month = capPeriod("month", reset);
		expect(month.end).toBe(reset);
		expect(month.start).toBe(Date.UTC(2026, 10, 3));
	});
});
