import type { ComputerState } from "@knightcode/bots-protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { cursorScale } from "../src/computer/BotCursor.tsx";
import { failureTitle, previewStage } from "../src/computer/ComputerPane.tsx";
import { ScreenViewer } from "../src/computer/ScreenViewer.tsx";
import { recordingTime } from "../src/computer/teach.ts";
import { stepCursor } from "../src/state/cursor.ts";

const computer = (status: ComputerState["status"], job?: ComputerState["job"]): ComputerState => ({
	status,
	screens: [],
	hoursUsed: 0,
	hoursIncluded: 0,
	...(job ? { job } : {}),
});
const loaded = { loading: false };
const loading = { loading: true };

describe("the computer preview", () => {
	it("keeps the startup status visible while the iframe is loading", () => {
		const html = renderToStaticMarkup(
			createElement(ScreenViewer, {
				capabilityUrl: "https://bots.example/api/computer/screen/test",
				mode: "view",
				status: "Waking up…",
			}),
		);
		expect(html).toContain("Waking up…");
		expect(html).toContain('aria-busy="true"');
		expect(html).toContain("pointer-events:none");
	});

	it("an asleep computer waits for a press, then wakes, then shows the live screen", () => {
		// Before the computer's state is known it is starting, never asleep (an awake one flashed "asleep" on load).
		expect(previewStage(undefined, false, loading)).toEqual({ kind: "starting", label: "Waking up…" });
		// The state failed to load: say so with Retry instead of waiting forever.
		expect(previewStage(undefined, false, loading, true)).toEqual({
			kind: "unreachable",
			title: "Can't reach the screen",
		});
		expect(previewStage(computer("sleeping"), false, loading)).toEqual({ kind: "asleep" });
		expect(previewStage(computer("off"), false, loading)).toEqual({ kind: "asleep" });
		expect(previewStage(computer("starting"), true, loading)).toEqual({ kind: "starting", label: "Waking up…" });
		// Awake, but the screen's page has not loaded yet: still waking, as the reference shows it.
		expect(previewStage(computer("awake"), true, loading)).toEqual({ kind: "starting", label: "Waking up…" });
		expect(previewStage(computer("awake"), true, loaded)).toEqual({ kind: "live" });
		expect(previewStage(computer("restoring"), true, loading)).toEqual({ kind: "starting", label: "Setting up…" });
	});

	it("a running job shows its step, or the action before the first step, even before a press", () => {
		expect(
			previewStage(computer("maintenance", { action: "update", step: "Saving the workspace" }), false, loading),
		).toEqual({
			kind: "starting",
			label: "Saving the workspace…",
		});
		expect(previewStage(computer("maintenance", { action: "update" }), false, loading)).toEqual({
			kind: "starting",
			label: "Updating…",
		});
	});

	it("says the screen can't be reached, naming the reason only when it helps", () => {
		expect(previewStage(computer("error"), true, loading)).toEqual({
			kind: "unreachable",
			title: "Can't reach the screen",
		});
		const failed = { loading: false, failure: { message: "The screen did not connect.", reason: "disconnected" } };
		expect(previewStage(computer("awake"), true, failed)).toEqual({
			kind: "unreachable",
			title: "Can't reach the screen",
		});
		expect(failureTitle({ message: "x", reason: "spending_limit" })).toBe("No computer time left");
		// Out of time: the stage offers more time.
		expect(
			previewStage(computer("sleeping"), true, { loading: false, failure: { message: "x", reason: "spending_limit" } }),
		).toEqual({
			kind: "unreachable",
			title: "No computer time left",
			outOfTime: true,
		});
		expect(failureTitle({ message: "x" })).toBe("Can't reach the screen");
	});
});

describe("the bot's pointer", () => {
	it("appears in place first, glides after, and a click right after a move waits for the glide", () => {
		const first = stepCursor(undefined, { x: 10, y: 20, click: false }, 1000);
		expect(first).toMatchObject({ seq: 1, clickSeq: 0, msSinceMove: null });
		const moved = stepCursor(first, { x: 300, y: 200, click: true }, 2000);
		expect(moved).toMatchObject({ seq: 2, clickSeq: 1, msSinceMove: 0 });
		// A second click in the same place, 200 ms later: no new move.
		const again = stepCursor(moved, { x: 300, y: 200, click: true }, 2200);
		expect(again).toMatchObject({ seq: 3, clickSeq: 2, msSinceMove: 200 });
	});

	it("scales with the screen's width, within limits", () => {
		expect(cursorScale(232)).toBe(0.75);
		expect(cursorScale(640)).toBeCloseTo(1.425);
		expect(cursorScale(1600)).toBe(1.8);
	});

	it("times a recording as m:ss", () => {
		expect(recordingTime(0, 9_500)).toBe("0:09");
		expect(recordingTime(0, 125_000)).toBe("2:05");
	});
});
