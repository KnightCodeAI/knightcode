import { describe, expect, test } from "vitest";
import { browserStepLabel, desktopStepLabel } from "../src/computers/screen-step.ts";

describe("screen step labels", () => {
	test("opening a page names its site, without www", () => {
		expect(browserStepLabel({ action: "navigate", url: "https://www.github.com/knightcode/bots" })).toBe(
			"Opening github.com",
		);
		expect(browserStepLabel({ action: "navigate", url: "not a url" })).toBe("Opening a page");
	});

	test("acting on a page says the kind of step, never what was typed", () => {
		expect(browserStepLabel({ action: "act", ref: "e3", do: "click" })).toBe("Clicking");
		const typed = browserStepLabel({ action: "act", ref: "e3", do: "type", text: "my secret plan" });
		expect(typed).toBe("Typing");
		expect(browserStepLabel({ action: "act", ref: "e3", do: "press", text: "control+l" })).toBe("Pressing Control+L");
		expect(browserStepLabel({ action: "fill", ref: "e3", secret: "hunter2" })).toBe("Filling in a sign-in");
	});

	test("reading the page counts as working; its downloads and scripts say nothing", () => {
		expect(browserStepLabel({ action: "snapshot" })).toBe("Reading the page");
		expect(browserStepLabel({ action: "downloads" })).toBeUndefined();
		expect(browserStepLabel({ action: "evaluate", script: "document.title" })).toBeUndefined();
	});

	test("desktop steps", () => {
		expect(desktopStepLabel({ action: "click", x: 1, y: 2 })).toBe("Clicking");
		expect(desktopStepLabel({ action: "key", keys: ["ctrl", "c"] })).toBe("Pressing Ctrl+C");
		expect(desktopStepLabel({ action: "type", text: "password123" })).toBe("Typing");
	});

	test("a long site name is cut short", () => {
		const label = browserStepLabel({ action: "navigate", url: `https://${"a".repeat(80)}.com` }) ?? "";
		expect(label.length).toBe(60);
		expect(label.endsWith("…")).toBe(true);
	});
});
