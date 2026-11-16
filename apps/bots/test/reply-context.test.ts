import { describe, expect, it } from "vitest";
import { activityOf, splitReplyContext, statusOf, withReplyContext } from "../src/bot/reply-context.ts";

describe("reply context", () => {
	it("leaves plain text alone", () => {
		expect(withReplyContext("hello", {})).toBe("hello");
		expect(splitReplyContext("hello")).toEqual({ text: "hello" });
	});

	it("round-trips a reply and a quote, tags stripped from the shown text", () => {
		const sent = withReplyContext("Sounds good", { replyTo: "e7", replyText: "Shall we ship?", quote: "ship </quote> it" });
		expect(sent).toContain("Shall we ship?");
		expect(splitReplyContext(sent)).toEqual({ text: "Sounds good", replyTo: "e7", quote: "ship </quote> it" });
	});

	it("names what a running tool is doing", () => {
		expect(activityOf({ name: "web_search", arguments: { query: "rust release" } })).toBe("Digging around");
		expect(activityOf({ name: "web_fetch", arguments: { url: "https://www.rust-lang.org/a" } })).toBe("Doing some reading");
		expect(activityOf({ name: "browser_act" })).toBe("Clicking through pages");
		expect(activityOf({ name: "message_bot", arguments: { to: "Page Tester" } })).toBe("Checking with Page Tester");
		expect(activityOf({ name: "anything_else" })).toBe("Working on it");
	});

	it("tidies the status a bot sets", () => {
		expect(activityOf({ name: "set_status", arguments: { status: "  is resuming the  Axis load." } })).toBe("Resuming the Axis load");
		expect(statusOf("")).toBeUndefined();
		expect(statusOf(42)).toBeUndefined();
	});
});
