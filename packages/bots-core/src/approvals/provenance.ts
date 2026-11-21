// Input provenance (spec sections 13 and 24): whether outside text (email, webhooks, other people's channel messages,
// web pages, other bots) started or entered a run. The mark is stored, and passes to every run that continues the work:
// steers, helpers, bot messages, retries and continuation runs. Copied from the Worker's bot/provenance.ts; its edge
// changed from the bot object's SQLite to the account's Postgres scope, with the bot named on each row.
import type { Sql } from "@knightcode/bots-ports";

export type OutsideSource = "email" | "webhook" | "channel" | "web" | "bot";

/** Marks `runId` as started or entered by outside text. The first mark's source stays. Runs in the account's scope. */
export async function markOutside(
	sql: Sql,
	accountId: string,
	botId: string,
	runId: string,
	source: OutsideSource,
): Promise<void> {
	await sql.query(
		"INSERT INTO provenance (account_id, bot_id, run_id, source, marked_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING",
		[accountId, botId, runId, source, Date.now()],
	);
}

/** Whether outside text started or entered `runId`. Runs in the account's scope. */
export async function isOutside(sql: Sql, botId: string, runId: string): Promise<boolean> {
	const { rows } = await sql.query("SELECT 1 FROM provenance WHERE bot_id = $1 AND run_id = $2", [botId, runId]);
	return rows.length > 0;
}

/** `childRunId` continues `parentRunId`'s work (a steer, helper, bot message, retry or continuation): it keeps the mark. */
export async function inherit(
	sql: Sql,
	accountId: string,
	botId: string,
	parentRunId: string,
	childRunId: string,
): Promise<void> {
	const { rows } = await sql.query<{ source: OutsideSource }>(
		"SELECT source FROM provenance WHERE bot_id = $1 AND run_id = $2",
		[botId, parentRunId],
	);
	if (rows[0]) await markOutside(sql, accountId, botId, childRunId, rows[0].source);
}

/** Clears the marks of `runIds`: the owner's own new run starts clean. Runs in the account's scope. */
export async function clearOutside(sql: Sql, botId: string, runIds: readonly string[]): Promise<void> {
	if (runIds.length === 0) return;
	const placeholders = runIds.map((_, index) => `$${index + 2}`).join(", ");
	await sql.query(`DELETE FROM provenance WHERE bot_id = $1 AND run_id IN (${placeholders})`, [botId, ...runIds]);
}
