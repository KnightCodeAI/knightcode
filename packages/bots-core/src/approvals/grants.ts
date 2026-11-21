// Standing grants (spec section 24): what a routine may do when outside text starts or enters its run. Only the owner
// sets one; outside text never creates or widens it. Copied from the Worker's bot/grants.ts unchanged.
import type { Grant } from "@knightcode/bots-protocol";
import type { ActionIntent } from "../actions/actions.ts";

/**
 * A target pattern: exact, or a prefix ending in "*" ("owner/*"). Case does not matter: repositories and email
 * addresses are case-insensitive, and the owner types "Owner/Repo" where a tool records "owner/repo".
 */
const matches = (pattern: string, target: string) => {
	const [p, t] = [pattern.trim().toLowerCase(), target.toLowerCase()];
	return p.endsWith("*") ? t.startsWith(p.slice(0, -1)) : p === t;
};

/** Whether `intent` fits the grant's actions, targets and limits, given what was already used today and in this run. */
export function withinGrant(
	grant: Grant,
	intent: ActionIntent,
	used: { day: number; run: number } = { day: 0, run: 0 },
): boolean {
	if (!grant.actions.includes(intent.tool)) return false;
	if (intent.target === undefined || !grant.targets.some((pattern) => matches(pattern, intent.target!))) return false;
	if (grant.limits.perDay !== undefined && used.day >= grant.limits.perDay) return false;
	if (grant.limits.perRun !== undefined && used.run >= grant.limits.perRun) return false;
	return true;
}
