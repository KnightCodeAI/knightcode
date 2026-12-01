// A failed Composio call as the bot hears it: the app's own error with the permissions it reports, and a missing
// permission said as one, since trying again cannot help.
import { describe, expect, it } from "vitest";
import { composioFailure } from "../src/providers/integration/composio/index.ts";

describe("a failed app call", () => {
	it("says a missing permission plainly, with what the action needed and the connection has", () => {
		const said = composioFailure("SLACK_SEND_MESSAGE", {
			error: "Request failed",
			data: { error: "missing_scope", needed: "chat:write", provided: "channels:read" },
		});
		expect(said).toContain("needed: chat:write; provided: channels:read");
		expect(said).toContain("connected without a permission this action needs");
		expect(said).toContain("Trying again will not help");
		expect(
			composioFailure("GMAIL_SEND_EMAIL", { data: { message: "Request had insufficient authentication scopes." } }),
		).toContain("Trying again will not help");
	});
	it("keeps another failure as the app said it", () => {
		const said = composioFailure("GMAIL_SEND_EMAIL", { error: "Rate limit exceeded", data: { message: "Try later" } });
		expect(said).toBe("GMAIL_SEND_EMAIL failed: Rate limit exceeded; Try later");
		expect(composioFailure("X", {})).toBe("X failed: the Composio call failed");
	});
});
