// Allow and Block rules match the same way on the server and in the settings preview.
import { expect, it } from "vitest";
import { ruleApplies, ruleText, siteHost } from "../src/rules.ts";

it("matches a site rule by host, however the owner wrote the site", () => {
	for (const written of ["https://example.com", "https://Example.com/some/path", "example.com", " EXAMPLE.COM "])
		expect(
			ruleApplies(
				{ kind: "site", value: written },
				{ tool: "browser.navigate", target: "https://example.com/login?next=1" },
			),
		).toBe(true);
	expect(
		ruleApplies({ kind: "site", value: "https://example.com" }, { tool: "x", target: "https://evil-example.com" }),
	).toBe(false);
	expect(
		ruleApplies({ kind: "site", value: "https://example.com" }, { tool: "x", target: "https://example.com.evil.net" }),
	).toBe(false);
	expect(ruleApplies({ kind: "site", value: "https://example.com" }, { tool: "x" })).toBe(false);
	expect(siteHost("mailto:someone")).toBe("mailto:someone");
});

it("matches a tool rule by its exact name", () => {
	expect(ruleApplies({ kind: "tool", value: "github.comment" }, { tool: "github.comment", target: "owner/repo" })).toBe(
		true,
	);
	expect(ruleApplies({ kind: "tool", value: "github.comment" }, { tool: "github.comments" })).toBe(false);
});

it("narrows a tool rule to one target and one bot", () => {
	const rule = { kind: "tool" as const, value: "email.send", target: "Dana@Example.com", botId: "b1" };
	expect(ruleApplies(rule, { tool: "email.send", target: "dana@example.com ", botId: "b1" })).toBe(true);
	expect(ruleApplies(rule, { tool: "email.send", target: "eve@example.com", botId: "b1" })).toBe(false);
	expect(ruleApplies(rule, { tool: "email.send", target: "dana@example.com", botId: "b2" })).toBe(false);
	expect(ruleApplies(rule, { tool: "email.send", botId: "b1" })).toBe(false);
	// A rule for every bot still matches any bot.
	expect(ruleApplies({ kind: "tool", value: "email.send" }, { tool: "email.send", botId: "b2" })).toBe(true);
	expect(ruleText(rule)).toBe("email.send to Dana@Example.com");
	expect(ruleText({ kind: "site", value: "https://example.com" })).toBe("https://example.com");
});

it("reads a delete from a tool name's first verb, after the app's prefix", async () => {
	const { destroysByName } = await import("../src/tool-words.ts");
	for (const name of [
		"delete_issue",
		"deleteItem",
		"GMAIL_DELETE_MESSAGE",
		"trash-email",
		"mutate_removeMember",
		"HUBSPOT_ARCHIVE_CONTACT",
		"purge.cache",
	])
		expect(
			destroysByName(name, name.startsWith("GMAIL") ? "gmail" : name.startsWith("HUBSPOT") ? "hubspot" : undefined),
			name,
		).toBe(true);
	for (const name of [
		"list_deleted_items",
		"get_trash_settings",
		"mark_spam",
		"create_issue",
		"unarchive_contact",
		"GMAIL_SEND_EMAIL",
		"removed_count",
	])
		expect(destroysByName(name, name.startsWith("GMAIL") ? "gmail" : undefined), name).toBe(false);
});
