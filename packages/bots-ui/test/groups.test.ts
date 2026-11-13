import type { Bot, ConversationView } from "@knightcode/bots-protocol";
import { describe, expect, it } from "vitest";
import { membersProblem } from "../src/groups/CreateGroup.tsx";
import { workingNames } from "../src/groups/TurnIndicator.tsx";

describe("groups", () => {
	it("holds 2 to 10 bots with a member as lead", () => {
		expect(membersProblem(["a"], "a")).toMatch(/at least 2/);
		expect(membersProblem(["a", "b"], "a")).toBeUndefined();
		expect(membersProblem(["a", "b"], "c")).toMatch(/lead/);
		expect(
			membersProblem(
				Array.from({ length: 11 }, (_, i) => `b${i}`),
				"b0",
			),
		).toMatch(/at most 10/);
	});
	it("names who is working", () => {
		const bots = new Map([
			["r", { name: "Reviewer" } as Bot],
			["s", { name: "Social" } as Bot],
		]);
		const view = (streaming: string[], running = true): ConversationView => ({
			running,
			hasEarlier: false,
			entries: streaming.map((botId, i) => ({
				kind: "message",
				id: `m${i}`,
				role: "assistant",
				text: "",
				createdAt: i,
				botId,
				streaming: true,
			})),
		});
		expect(workingNames(view([], false), bots)).toBeUndefined();
		expect(workingNames(view([]), bots)).toEqual([]);
		expect(workingNames(view(["r"]), bots)).toEqual(["Reviewer"]);
		expect(workingNames(view(["r", "s", "r"]), bots)).toEqual(["Reviewer", "Social"]);
	});
});
