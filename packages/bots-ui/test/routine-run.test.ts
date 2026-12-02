// A routine's run in the chat: the line under its row, and the event laid out for its kind in the opened run.
import { describe, expect, it } from "vitest";
import { eventParts, runPreview } from "../src/chat/RoutineRun.tsx";

describe("a routine's run in the chat", () => {
	it("previews the answer with a list's items joined by dots, an introducing line by a space", () => {
		expect(
			runPreview(
				"Three things today:\n\n1. **10:00** design review with Priya\n2. Invoice #2231 is overdue\n- The freeze starts at 17:00",
			),
		).toBe(
			"Three things today: 10:00 design review with Priya · Invoice #2231 is overdue · The freeze starts at 17:00",
		);
		expect(runPreview("One line.")).toBe("One line.");
	});

	it("lays out an email under its subject and a webhook's JSON formatted", () => {
		expect(
			eventParts({ source: "email", event: "From: ada@example.com\nSubject: Invoice 2231\n\nIt is overdue.\n\nAda" }),
		).toEqual({ subject: "Invoice 2231", body: "It is overdue.\n\nAda" });
		expect(eventParts({ source: "webhook", event: '{"type":"deploy","ok":true}' })).toEqual({
			body: '{\n  "type": "deploy",\n  "ok": true\n}',
			code: true,
		});
		// Not JSON: the body as it came.
		expect(eventParts({ source: "webhook", event: "plain text" })).toEqual({ body: "plain text" });
		// A Slack post's first line is the title the row shows.
		expect(eventParts({ source: "slack", event: "mention by Ada in #deploys\nship it?" })).toEqual({
			body: "ship it?",
		});
	});
});
