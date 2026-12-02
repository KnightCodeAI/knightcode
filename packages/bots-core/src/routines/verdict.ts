// What a routine run says of itself before it ends, through my_routines: that it found nothing new (nothing is shown
// or sent, as with a PASS answer, which models often write as a sentence instead), or that its task could not be done
// (the run shows as failed with the reason, though the bot answered). Kept in the bot's meta under the run's request
// id until the run's end reads it. A failed run is never quiet: the owner hears why.
import type { Sql } from "@knightcode/bots-ports";
import { meta, setMeta } from "../bots/bots.ts";

export type RunVerdict = { quiet: true } | { failed: string };

/** The longest failure reason kept; the run history shows it beside the run. */
export const FAIL_REASON_MAX = 300;

const keyOf = (requestId: string) => `routine_verdict:${requestId}`;

export async function runVerdict(sql: Sql, botId: string, requestId: string): Promise<RunVerdict | undefined> {
	const saved = await meta(sql, botId, keyOf(requestId));
	return saved ? (JSON.parse(saved) as RunVerdict) : undefined;
}

/** Records what the run said; a failure already recorded is kept over a later "nothing new". */
export async function setRunVerdict(
	sql: Sql,
	accountId: string,
	botId: string,
	requestId: string,
	verdict: RunVerdict,
): Promise<RunVerdict> {
	const current = await runVerdict(sql, botId, requestId);
	const kept =
		current && "failed" in current && "quiet" in verdict
			? current
			: "failed" in verdict
				? { failed: verdict.failed.replace(/\s+/g, " ").trim().slice(0, FAIL_REASON_MAX) }
				: verdict;
	await setMeta(sql, accountId, botId, keyOf(requestId), JSON.stringify(kept));
	return kept;
}

/** What the run said, read once its run ends; the record goes. */
export async function takeRunVerdict(sql: Sql, botId: string, requestId: string): Promise<RunVerdict | undefined> {
	const verdict = await runVerdict(sql, botId, requestId);
	await sql.query("DELETE FROM bot_meta WHERE bot_id = $1 AND key = $2", [botId, keyOf(requestId)]);
	return verdict;
}
