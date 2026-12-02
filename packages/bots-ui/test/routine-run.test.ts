// A routine's run in the chat: the few words on its row, and the event laid out for its kind in the opened run.
import { describe, expect, it } from "vitest";
import { eventParts, runLabel } from "../src/chat/RoutineRun.tsx";

describe("a routine's run in the chat", () => {
	it("names what started a run in a few words for its row", () => {
		expect(runLabel({ source: "email", title: "Received an email from ada@example.com" })).toBe("New email");
		expect(runLabel({ source: "slack", title: "Raghav mentioned it in #deploys" })).toBe("Slack mention");
		expect(runLabel({ source: "slack", title: "Raghav posted in #deploys" })).toBe("New Slack message");
		expect(runLabel({ source: "github", title: "PR #12 opened in ada/site" })).toBe("PR #12 opened");
		expect(runLabel({ source: "webhook", title: "Received a webhook: deploy.finished" })).toBe("Webhook received");
		expect(runLabel({ source: "schedule", title: "Ran on its schedule" })).toBe("Scheduled run");
		for (const source of ["email", "webhook", "slack", "github", "app", "schedule", "reminder", "test"] as const)
			expect(runLabel({ source, title: "x" }).split(" ").length).toBeLessThanOrEqual(5);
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
		// A pull request: its number and title, then its description and link.
		expect(
			eventParts({
				source: "github",
				event:
					"event: pr.opened\nrepository: ada/site\nnumber: 13\ntitle: Add retry\nby: ada\ndescription:\nRetries uploads.\nurl: https://github.com/ada/site/pull/13",
			}),
		).toEqual({ subject: "#13 Add retry", body: "Retries uploads.\n\nhttps://github.com/ada/site/pull/13" });
		// A Slack post's first line is the title the row shows.
		expect(eventParts({ source: "slack", event: "mention by Ada in #deploys\nship it?" })).toEqual({
			body: "ship it?",
		});
	});
});
