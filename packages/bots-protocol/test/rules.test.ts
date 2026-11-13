// Allow and Block rules match the same way on the server and in the settings preview.
import { expect, it } from "vitest";
import { ruleApplies, siteHost } from "../src/rules.ts";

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
