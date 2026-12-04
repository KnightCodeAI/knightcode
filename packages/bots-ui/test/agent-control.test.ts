import type { InboxItem } from "@knightcode/bots-protocol";
import { describe, expect, it } from "vitest";
import { AGENT_STEP_MS, controlMode, openTakeover } from "../src/computer/agent-control.ts";
import { dotAlpha } from "../src/computer/AgentLayer.tsx";
import { stepScreen } from "../src/state/cursor.ts";

const item = (over: Partial<InboxItem>): InboxItem => ({
	id: "i1",
	kind: "takeover",
	botId: "reviewer",
	title: "Sign in to example.com",
	entryId: "e7",
	createdAt: 0,
	pinned: false,
	done: false,
	read: false,
	...over,
});

describe("who has the bot's screen", () => {
	const step = stepScreen(undefined, "Clicking", 1_000);

	it("the bot is in control while its run works the screen, and stops being once the run ends or goes quiet", () => {
		const base = { working: true, step, now: 2_000, controlling: false, asking: false };
		expect(controlMode(base)).toBe("agent");
		expect(controlMode({ ...base, working: false })).toBe("watching");
		expect(controlMode({ ...base, now: 1_000 + AGENT_STEP_MS + 1 })).toBe("watching");
		// A run that has not touched its screen leaves it to watching.
		expect(controlMode({ ...base, step: undefined })).toBe("watching");
	});

	it("the owner taking over wins over the bot, and the bot asking for them wins over its working", () => {
		const base = { working: true, step, now: 2_000, controlling: false, asking: false };
		expect(controlMode({ ...base, controlling: true })).toBe("user");
		expect(controlMode({ ...base, asking: true })).toBe("asking");
		expect(controlMode({ ...base, asking: true, controlling: true })).toBe("user");
	});

	it("each step bumps its count and time, keeping only its words", () => {
		const next = stepScreen(step, "Opening github.com", 1_500);
		expect(next).toEqual({ label: "Opening github.com", at: 1_500, seq: 2 });
	});

	it("finds the bot's open takeover request, and not a done one or another bot's", () => {
		expect(openTakeover([item({})], "reviewer")).toEqual({ entryId: "e7", reason: "Sign in to example.com" });
		expect(openTakeover([item({ done: true })], "reviewer")).toBeUndefined();
		expect(openTakeover([item({ botId: "social" })], "reviewer")).toBeUndefined();
		expect(openTakeover([item({ kind: "question" })], "reviewer")).toBeUndefined();
		expect(openTakeover(undefined, "reviewer")).toBeUndefined();
	});
});

describe("the dot field", () => {
	it("rises from the bottom: dots at the foot are brighter than in the middle, and none at the top", () => {
		const at = (y: number) => Math.max(...[0, 0.5, 1, 1.5, 2, 2.5].map((t) => dotAlpha(100, y, 400, t, [], 30)));
		expect(at(395)).toBeGreaterThan(at(200));
		expect(at(20)).toBe(0);
	});

	it("lights a trail where the pointer just was, fading with distance", () => {
		const trail = [{ x: 100, y: 100, w: 0.18 }];
		const near = dotAlpha(100, 100, 400, 0, trail, 30);
		const far = dotAlpha(220, 100, 400, 0, trail, 30);
		expect(near).toBeGreaterThan(0.15);
		expect(far).toBeLessThan(0.01);
		// Never brighter than the cap, however many places pile up.
		expect(dotAlpha(100, 390, 400, 0, Array(15).fill(trail[0]), 30)).toBeLessThanOrEqual(0.9);
	});
});
