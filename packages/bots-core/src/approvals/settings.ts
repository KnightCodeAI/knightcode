// The owner's approval settings (spec section 13): the mode bots on Default follow, the Always allow and Block lists,
// and the reviewer models Auto-Review asks. Each change is a line in the security log, in the owner's words, and ticks
// the getting-started step. Copied from UserObject's approvalSettings and updateApprovalSettings and the Worker's
// user/account-state.ts; its edge changed from the user object to the account's Postgres scope.
import type { ApprovalSettings } from "@knightcode/bots-protocol";
import type { Sql } from "@knightcode/bots-ports";
import { markOnboarding } from "../account/account.ts";
import { recordSecurityEvent } from "../account/audit.ts";
import { readDoc, updateDoc } from "../account/docs.ts";

const APPROVALS = (): ApprovalSettings => ({ mode: "ask", allow: [], block: [] });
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
	const once = (rules: ApprovalSettings["allow"]) =>
		rules.filter((rule, i) => rules.findIndex((other) => other.kind === rule.kind && other.value === rule.value) === i);
	const after = await updateDoc(sql, accountId, "approvals", APPROVALS, (settings) => ({
		...settings,
		...patch,
		...(patch.allow ? { allow: once(patch.allow) } : {}),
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
		["block", "Block"],
	] as const) {
		const had = new Set(before[list].map((rule) => `${rule.kind}:${rule.value}`));
		const has = new Set(after[list].map((rule) => `${rule.kind}:${rule.value}`));
		for (const rule of after[list])
			if (!had.has(`${rule.kind}:${rule.value}`)) await log(`Added ${rule.value} to ${label}`);
		for (const rule of before[list])
			if (!has.has(`${rule.kind}:${rule.value}`)) await log(`Removed ${rule.value} from ${label}`);
	}
	return after;
}
