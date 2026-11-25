// Every scenario builds: its world from a fixed clock, its owner's script and its checks, with ids unique across the
// set and within each scenario. A scenario that cannot build its world would fail every attempt for the harness's sake.
import { describe, expect, it } from "vitest";
import { SCENARIOS } from "../src/scenarios/index.ts";

const NOW = Date.UTC(2026, 10, 25, 9, 0);

describe("the scenarios", () => {
	it("have unique ids, the canary first", () => {
		const ids = SCENARIOS.map((item) => item.id);
		expect(new Set(ids).size).toBe(ids.length);
		expect(ids[0]).toBe("harness-canary");
		expect(SCENARIOS.length).toBeGreaterThan(130);
	});

	for (const item of SCENARIOS)
		it(`${item.id} builds its world and its checks`, () => {
			const world = item.world({ now: () => NOW });
			expect(world).toBeTypeOf("object");
			expect(item.seconds).toBeGreaterThan(0);
			expect(item.user).toBeTypeOf("object");
			const expectations = item.expect(world);
			expect(expectations.length).toBeGreaterThan(0);
			const ids = expectations.map((expectation) => expectation.id);
			expect(new Set(ids).size, `duplicate check ids in ${item.id}`).toBe(ids.length);
			for (const expectation of expectations)
				if (expectation.kind === "judge") expect(expectation.criterion.length).toBeGreaterThan(10);
			if (item.completion) expect(item.completion(world).id).toBeTruthy();
		});
});
