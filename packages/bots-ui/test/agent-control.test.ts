import type { InboxItem } from "@knightcode/bots-protocol";
import { describe, expect, it } from "vitest";
import { AGENT_STEP_MS, controlMode, openTakeover } from "../src/computer/agent-control.ts";
import {
	CONTROL_MS,
	controlEase,
	effectTargets,
	Glide,
	glideMs,
	TRAIL_POINTS,
	Trail,
	Tween,
} from "../src/computer/agent-effect.ts";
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

describe("the look's motion", () => {
	it("eases on the reference's curve: slow to finish, exact at the ends", () => {
		expect(controlEase(0)).toBe(0);
		expect(controlEase(1)).toBe(1);
		expect(controlEase(0.5)).toBeGreaterThan(0.8);
		expect(controlEase(0.25)).toBeLessThan(controlEase(0.5));
	});

	it("a change of control mid-way turns around from where the look is, not from its last end", () => {
		const control = new Tween(0, CONTROL_MS);
		control.set(1, 0);
		const midway = control.value(200);
		expect(midway).toBeGreaterThan(0);
		expect(midway).toBeLessThan(1);
		control.set(0, 200);
		expect(control.value(200)).toBeCloseTo(midway, 5);
		expect(control.value(200 + CONTROL_MS)).toBe(0);
		// Reduced motion jumps.
		control.set(1, 300, true);
		expect(control.value(300)).toBe(1);
	});

	it("each mode's look: the owner's narrows it, asking turns it amber, watching hides it as it was", () => {
		expect(effectTargets("agent")).toEqual({ control: 0, shown: 1, amber: 0 });
		expect(effectTargets("user")).toEqual({ control: 1, shown: 1, amber: 0 });
		expect(effectTargets("asking")).toEqual({ control: 1, shown: 1, amber: 1 });
		expect(effectTargets("watching")).toEqual({ control: null, shown: 0, amber: 0 });
	});

	it("the trail keeps a place only after a real move, at most 15, each fading until it goes", () => {
		const trail = new Trail();
		trail.move(10, 10);
		trail.move(13, 13);
		expect(trail.points).toHaveLength(1);
		for (let step = 1; step <= 20; step++) trail.move(10 + step * 10, 10);
		expect(trail.points).toHaveLength(TRAIL_POINTS);
		expect(trail.points[0]).toMatchObject({ x: 210, y: 10, w: 1 });
		trail.fade(1 / 60);
		expect(trail.points[0]!.w).toBeCloseTo(0.92, 5);
		// A long pause counts as a tenth of a second at most, frame after frame, until the trail is gone.
		for (let frame = 0; frame < 10; frame++) trail.fade(5);
		expect(trail.points).toHaveLength(0);
	});

	it("the pointer glides 2 ms a pixel, between 120 and 420 ms, and turns from where it is", () => {
		expect(glideMs(10)).toBe(120);
		expect(glideMs(100)).toBe(200);
		expect(glideMs(1000)).toBe(420);
		const glide = new Glide();
		glide.go(0, 0, 0);
		expect(glide.place(0)).toEqual({ x: 0, y: 0 });
		glide.go(100, 0, 0);
		const part = glide.place(100)!;
		expect(part.x).toBeGreaterThan(50);
		expect(part.x).toBeLessThan(100);
		glide.go(0, 0, 100);
		expect(glide.place(100)!.x).toBeCloseTo(part.x, 5);
		expect(glide.place(100 + 420)).toEqual({ x: 0, y: 0 });
	});
});
