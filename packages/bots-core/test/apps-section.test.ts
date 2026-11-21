// The apps section of a bot's prompt, copied from the Worker's test/apps-section.test.ts.
import { describe, expect, it } from "vitest";
import { appsText } from "../src/connectors/bot-apps.ts";

describe("apps section", () => {
	it("names the owner's connected apps the bot lacks, and use_app", () => {
		const text = appsText({ mine: [], others: [{ id: "gmail", name: "Gmail" }] });
		expect(text).toContain("You use no apps yet.");
		expect(text).toContain("not turned on for you: Gmail");
		expect(text).toContain("use_app");
		expect(text).toContain("never from the owner's mailbox");
	});

	it("lists the bot's own apps and flags one to reconnect", () => {
		const text = appsText({
			mine: [
				{ id: "gmail", name: "Gmail", connected: true },
				{ id: "slack", name: "Slack", connected: false },
			],
			others: [],
		});
		expect(text).toContain(
			"Apps you use (load their tools with tool_search): Gmail, Slack (the owner must reconnect it).",
		);
		expect(text).not.toContain("not turned on for you");
	});
});
