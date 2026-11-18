// apps/bots/test/today.test.ts
import { expect, it } from "vitest";
import { todayText } from "../src/tools/catalog.ts";

it("gives the owner's date, not UTC's, and falls back to UTC for an unknown zone", () => {
	// 23:53 UTC on 18 November is already 19 November in India.
	const now = new Date("2026-11-18T23:53:00Z");
	expect(todayText("Asia/Kolkata", now)).toContain("Asia/Kolkata; today there is Thursday, 19 November 2026");
	expect(todayText("Not/AZone", now)).toContain("UTC; today there is Wednesday, 18 November 2026");
});
