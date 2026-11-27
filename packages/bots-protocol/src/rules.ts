// How an Always allow, Always ask or Block rule matches an action, shared by the server (which decides) and the settings
// preview (which explains), so the two never disagree. A tool rule names the tool exactly, and when it is narrowed to a
// target, matches only actions aimed at that target (case and spaces aside: "Dana@Example.com" is dana@example.com). A
// site rule names a site however the owner wrote it ("https://example.com/path", "example.com", "Example.com") and
// matches actions aimed at that host. A rule narrowed to one bot matches only that bot's actions.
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

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export function ruleApplies(
	rule: Pick<Rule, "kind" | "value" | "target" | "botId">,
	action: { tool: string; target?: string; botId?: string },
): boolean {
	if (rule.botId !== undefined && rule.botId !== action.botId) return false;
	if (rule.kind === "tool")
		return (
			rule.value.trim() === action.tool &&
			(rule.target === undefined || (action.target !== undefined && same(rule.target, action.target)))
		);
	return action.target !== undefined && action.target.trim() !== "" && siteHost(action.target) === siteHost(rule.value);
}

/** A rule in a few words, as the settings list and the security log show it: "email.send to dana@example.com". */
export function ruleText(rule: Pick<Rule, "kind" | "value" | "target">): string {
	return rule.kind === "tool" && rule.target ? `${rule.value} to ${rule.target}` : rule.value;
}
