// How an Allow or Block rule matches an action, shared by the server (which decides) and the settings preview (which
// explains), so the two never disagree. A tool rule names the tool exactly. A site rule names a site however the owner
// wrote it ("https://example.com/path", "example.com", "Example.com") and matches actions aimed at that host.
import type { Rule } from "./entities.ts";

/** The host a site rule or an action's target names, lowercased; the text itself when it is not an address. */
export function siteHost(value: string): string {
	const text = value.trim().toLowerCase();
	try {
		return new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(text) ? text : `https://${text}`).hostname;
	} catch {
		return text;
	}
}

export function ruleApplies(rule: Pick<Rule, "kind" | "value">, action: { tool: string; target?: string }): boolean {
	if (rule.kind === "tool") return rule.value.trim() === action.tool;
	return action.target !== undefined && action.target.trim() !== "" && siteHost(action.target) === siteHost(rule.value);
}
