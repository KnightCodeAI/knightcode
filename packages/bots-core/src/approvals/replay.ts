// Replay: what a new rule on the Always allow, Always ask or Block list would have changed, over the bots' actions of the
// last 30 days. Each action is placed by the lists alone, today and with the rule added: refused (Block), asks first
// (Always ask), runs without asking (Always allow), or left to the approval mode and the run (the reviewer, outside text,
// a routine's grant), which a replay cannot know after the fact. The actions whose place changes are the answer.
import type { ApprovalSettings, Rule } from "@knightcode/bots-protocol";
import type { ActionIntent } from "../actions/actions.ts";
import type { Sql } from "@knightcode/bots-ports";
import { ruleMatches } from "./policy.ts";
import { approvalSettings } from "./settings.ts";

export const REPLAY_DAYS = 30;
const REPLAY_ACTIONS = 500;
const CHANGED_SHOWN = 20;

export type ListPlace = "refused" | "asks" | "runs" | "mode";
export type ReplayList = "allow" | "ask" | "block";

/** Where the lists alone put an action. */
export function listPlace(
	lists: Pick<ApprovalSettings, "allow" | "ask" | "block">,
	action: ActionIntent,
	botId: string,
): ListPlace {
	if (lists.block.some((rule) => ruleMatches(rule, action, botId))) return "refused";
	if ((lists.ask ?? []).some((rule) => ruleMatches(rule, action, botId))) return "asks";
	if (lists.allow.some((rule) => ruleMatches(rule, action, botId))) return "runs";
	return "mode";
}

export interface ReplayResult {
	/** Actions read (the last REPLAY_DAYS days, at most REPLAY_ACTIONS). */
	checked: number;
	/** How many would have been placed differently. */
	total: number;
	/** The newest of them. */
	changed: { title: string; botId: string; at: number; before: ListPlace; after: ListPlace }[];
}

/** What adding `rule` to `list` would have changed. Runs in the account's scope. */
export async function replayRule(
	sql: Sql,
	accountId: string,
	list: ReplayList,
	rule: Omit<Rule, "id">,
	now = Date.now(),
): Promise<ReplayResult> {
	const lists = await approvalSettings(sql, accountId);
	const candidate = { ...rule, id: "replay" } as Rule;
	const after = { ...lists, [list]: [...(lists[list] ?? []), candidate] };
	const { rows } = await sql.query<{ bot_id: string; intent: ActionIntent; created_at: string }>(
		"SELECT bot_id, intent, created_at FROM actions WHERE created_at >= $1 ORDER BY created_at DESC LIMIT $2",
		[now - REPLAY_DAYS * 86_400_000, REPLAY_ACTIONS],
	);
	const changed: ReplayResult["changed"] = [];
	for (const row of rows) {
		const before = listPlace(lists, row.intent, row.bot_id);
		const next = listPlace(after, row.intent, row.bot_id);
		if (before !== next)
			changed.push({
				title: row.intent.title ?? row.intent.tool,
				botId: row.bot_id,
				at: Number(row.created_at),
				before,
				after: next,
			});
	}
	return { checked: rows.length, total: changed.length, changed: changed.slice(0, CHANGED_SHOWN) };
}
