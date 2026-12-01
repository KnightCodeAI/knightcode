// What a model change costs: the bot's last 30 days of model use, repriced at the new model's prices per million tokens.
import { describe, expect, it } from "vitest";
import { modelCostNote } from "../src/bots/index.ts";

describe("a model change's cost", () => {
	it("reprices the last 30 days of tokens at the new model's prices", () => {
		const used = { input: 2_000_000, output: 500_000, cost: 13.5 };
		expect(modelCostNote(used, { input: 1, output: 5 })).toBe(
			"Over the last 30 days your model use cost $13.50; the same work on the new model would have cost about $4.50. Tell the owner.",
		);
	});
	it("says nothing for a bot that used no tokens, and does not guess a sign-in's or local model's cost", () => {
		expect(modelCostNote({ input: 0, output: 0, cost: 0 }, { input: 1, output: 5 })).toBeUndefined();
		expect(modelCostNote({ input: 10, output: 10, cost: 0.01 }, { input: 0, output: 0 })).toMatch(
			/no per-token price here/,
		);
		expect(modelCostNote({ input: 10, output: 10, cost: 0.01 }, undefined)).toMatch(/is not estimated/);
	});
});
