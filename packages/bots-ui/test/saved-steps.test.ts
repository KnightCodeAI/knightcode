import type { SavedSteps } from "@knightcode/bots-protocol";
import { describe, expect, it } from "vitest";
import { replayLine, replayMessage, shownStep } from "../src/computer/SavedStepsDock.tsx";

const saved = (extra: Partial<SavedSteps> = {}): SavedSteps => ({
	id: "s1",
	label: "Download statement",
	steps: [],
	placeholders: [],
	savedAt: 0,
	replays: 0,
	...extra,
});

describe("the saved steps dock", () => {
	it("asks the bot in the chat, with the values typed", () => {
		expect(replayMessage("Download statement", {})).toBe("Replay the saved steps “Download statement”.");
		expect(replayMessage("Book a room", { city: " Paris ", check_in: "May 3", empty: " " })).toBe(
			"Replay the saved steps “Book a room” with city: Paris, check in: May 3.",
		);
	});

	it("shows a value filled at replay as a named slot", () => {
		expect(shownStep('type textbox "Search" "{{month}}"')).toBe('type textbox "Search" ‹month›');
		expect(shownStep('type textbox "Search" "{{check_in}} night"')).toBe('type textbox "Search" "‹check in› night"');
		expect(shownStep("open https://bank.example/")).toBe("open https://bank.example/");
	});

	it("says how the replays went", () => {
		const now = new Date(2026, 11, 4, 15, 30).getTime();
		const today = new Date(2026, 11, 4, 15, 26).getTime();
		expect(replayLine(saved(), now)).toBe("Not replayed yet");
		expect(replayLine(saved({ replays: 1, lastReplayAt: today, lastOutcome: { ok: true } }), now)).toMatch(
			/^Replayed once, last today 3:26/,
		);
		expect(replayLine(saved({ replays: 3, lastReplayAt: today, lastOutcome: { ok: true } }), now)).toMatch(
			/^Replayed 3 times, last today/,
		);
		expect(
			replayLine(saved({ replays: 2, lastReplayAt: today, lastOutcome: { ok: false, step: 4, reason: "gone" } }), now),
		).toMatch(/^Last replay stopped at step 4 \(Today 3:26/);
	});
});
