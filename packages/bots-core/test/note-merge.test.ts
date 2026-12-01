// Merging duplicate notes keeps what the notes it replaces carried: the owner's quote, an end day every one had,
// their type, and the mark of outside text, so a merge never makes a passing fact permanent or a borrowed one the owner's.
import { describe, expect, it } from "vitest";
import { mergedKeeps } from "../src/memory/dream.ts";

const note = (over: Partial<Parameters<typeof mergedKeeps>[0][number]> = {}) => ({
	type: "fact" as const,
	evergreen: false,
	outside: false,
	updatedAt: 1,
	...over,
});

describe("a merged note", () => {
	it("keeps the newest quote, and an end day only when every note had one", () => {
		expect(
			mergedKeeps([
				note({ quote: "I fly to Lisbon on the 3rd", updatedAt: 1, endsOn: "2026-12-04" }),
				note({ quote: "Back on the 6th", updatedAt: 2, endsOn: "2026-12-06" }),
			]),
		).toEqual({ type: "fact", endsOn: "2026-12-06", quote: "Back on the 6th" });
		// One of them lasts: the merged note lasts too.
		expect(mergedKeeps([note({ endsOn: "2026-12-04" }), note()])).not.toHaveProperty("endsOn");
	});
	it("keeps a shared type and evergreen, and the outside mark when any note came from outside text", () => {
		expect(
			mergedKeeps([note({ type: "preference", evergreen: true }), note({ type: "preference", evergreen: true })]),
		).toEqual({
			type: "preference",
			evergreen: true,
		});
		expect(mergedKeeps([note({ type: "decision", updatedAt: 1 }), note({ type: "fact", updatedAt: 5 })]).type).toBe(
			"fact",
		);
		expect(mergedKeeps([note({ outside: true }), note()])).toMatchObject({ outside: true, pending: false });
	});
});
