// The owner's approval settings (spec section 13): the mode bots on Default follow, the Always allow, Always ask and
// Block lists,
// and the reviewer models Auto-Review asks. Each change is a line in the security log, in the owner's words, and ticks
// the getting-started step. Copied from UserObject's approvalSettings and updateApprovalSettings and the Worker's
// user/account-state.ts; its edge changed from the user object to the account's Postgres scope.
import { type ApprovalSettings, type Rule, ruleText } from "@knightcode/bots-protocol";
import type { Sql } from "@knightcode/bots-ports";
import { markOnboarding } from "../account/account.ts";
import { recordSecurityEvent } from "../account/audit.ts";
import { readDoc, updateDoc } from "../account/docs.ts";

const APPROVALS = (): ApprovalSettings => ({ mode: "ask", allow: [], block: [] });

/** How many rules each list (Always allow, Always ask, Block) keeps: every action a bot takes reads them. */
export const LIST_RULES_MAX = 200;
const MODE_NAME = { ask: "Ask", auto: "Auto-Review", never: "Never ask" } as const;

/** The account's approval settings. Runs in the account's scope. */
export function approvalSettings(sql: Sql, accountId: string): Promise<ApprovalSettings> {
	return readDoc(sql, accountId, "approvals", APPROVALS);
}

/** Changes them; a rule already on a list is not added again. Runs in the account's scope. */
export async function updateApprovalSettings(
	sql: Sql,
	accountId: string,
	patch: Partial<ApprovalSettings>,
): Promise<ApprovalSettings> {
	await markOnboarding(sql, accountId, "approvals");
	const before = await approvalSettings(sql, accountId);
	// Each "Always allow" on the same tool used to add one more.
	const once = (rules: Rule[]) => rules.filter((rule, i) => rules.findIndex((other) => key(other) === key(rule)) === i);
	const after = await updateDoc(sql, accountId, "approvals", APPROVALS, (settings) => ({
		...settings,
		...patch,
		...(patch.allow ? { allow: once(patch.allow) } : {}),
		...(patch.ask ? { ask: once(patch.ask) } : {}),
		...(patch.block ? { block: once(patch.block) } : {}),
	}));
	// What changed, in the owner's words: the mode, and rules added to or removed from each list.
	const log = (text: string) => recordSecurityEvent(sql, accountId, { kind: "approvals", text });
	if (after.mode !== before.mode)
		await log(`Approval mode changed from ${MODE_NAME[before.mode]} to ${MODE_NAME[after.mode]}`);
	if ((after.rules ?? "").trim() !== (before.rules ?? "").trim())
		await log(after.rules?.trim() ? "Approval rules changed" : "Approval rules removed");
	for (const [list, label] of [
		["allow", "Always allow"],
		["ask", "Always ask"],
		["block", "Block"],
	] as const) {
		const had = new Set((before[list] ?? []).map(key));
		const has = new Set((after[list] ?? []).map(key));
		for (const rule of after[list] ?? []) if (!had.has(key(rule))) await log(`Added ${ruleText(rule)} to ${label}`);
		for (const rule of before[list] ?? [])
			if (!has.has(key(rule))) await log(`Removed ${ruleText(rule)} from ${label}`);
	}
	return after;
}

/** Two rules are the same rule when they match the same actions: kind, value, target (case aside) and bot. */
const key = (rule: Rule) => `${rule.kind}:${rule.value}:${rule.target?.trim().toLowerCase() ?? ""}:${rule.botId ?? ""}`;
