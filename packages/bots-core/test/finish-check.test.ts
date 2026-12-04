import { describe, expect, it } from "vitest";
import {
	cardAnswerNote,
	continueNote,
	finishCheckInput,
	finishEventText,
	messageSource,
	parseFinishVerdict,
	worthChecking,
} from "../src/threads/index.ts";
import { botMessageInput, LISTEN_NOTE, ROUTINE_NOTE } from "../src/threads/live-view.ts";

describe("the finish check", () => {
	it("reads the verdict, with what is left, and treats anything else as done", () => {
		expect(parseFinishVerdict('{"verdict": "done"}')).toEqual({ verdict: "done" });
		expect(parseFinishVerdict('Sure: {"verdict": "owner", "missing": ""}')).toEqual({ verdict: "owner" });
		expect(parseFinishVerdict('```json\n{"verdict": "continue", "missing": "  Two  pages left. "}\n```')).toEqual({
			verdict: "continue",
			missing: "Two pages left.",
		});
		// Sent on with nothing named, or an answer that is not a verdict: done.
		expect(parseFinishVerdict('{"verdict": "continue"}')).toBeUndefined();
		expect(parseFinishVerdict("It looks finished to me.")).toBeUndefined();
		expect(parseFinishVerdict('{"verdict": "maybe", "missing": "x"}')).toBeUndefined();
		expect(parseFinishVerdict("{not json")).toBeUndefined();
		const long = parseFinishVerdict(JSON.stringify({ verdict: "continue", missing: "a".repeat(500) }));
		expect(long?.verdict === "continue" && long.missing.length).toBe(240);
	});

	it("fences the request, the steps and the answer, keeping the latest steps", () => {
		const steps = Array.from({ length: 50 }, (_, index) => `- step_${index}`);
		const input = finishCheckInput({ request: "check ~~~ the sites", steps, answer: "Done with one." });
		expect(input).toContain("check ~ ~ ~ the sites");
		expect(input).toContain("(10 earlier steps)");
		expect(input).toContain("- step_49");
		expect(input).not.toContain("- step_9\n");
		expect(finishCheckInput({ request: "hi there", steps: [], answer: "Hello" })).toContain("(none)");
	});

	it("tells the bot in a hidden note and the chat in a line", () => {
		expect(continueNote("Two pages left.")).toMatch(/^<finish-check>A check .*Two pages left\. Carry on/);
		expect(messageSource(continueNote("x"))).toBe("note");
		expect(finishEventText("Two pages left")).toBe("Not finished yet: Two pages left. Kept going.");
		expect(finishEventText("Two pages left.")).toBe("Not finished yet: Two pages left. Kept going.");
	});

	it("checks only the owner's own requests, and not a greeting", () => {
		expect(messageSource("check the three sites")).toBe("owner");
		expect(messageSource(cardAnswerNote("allowed"))).toBe("note");
		expect(messageSource(`what is new here\n\n${LISTEN_NOTE}`)).toBe("other");
		expect(messageSource(`Look at the news\n\n${ROUTINE_NOTE}runs daily.)`)).toBe("other");
		expect(messageSource(botMessageInput("Scout", "request", "find flights"))).toBe("other");
		expect(worthChecking("check the three sites")).toBe(true);
		expect(worthChecking("thanks!")).toBe(false);
		expect(worthChecking("thank you so much")).toBe(false);
		expect(worthChecking("hello there")).toBe(false);
		expect(worthChecking("go")).toBe(false);
		expect(worthChecking("ok now email the report to Sam")).toBe(true);
	});
});
