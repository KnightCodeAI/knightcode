// Recovery, the slow safety net: at start and every 30 s a worker finds bots whose harness has live work (a task not
// terminal) but whose lease nobody holds, which means the process running them died, and wakes them. Normal work
// never waits for this: it starts where it is created.
import { asSystem } from "@knightcode/bots-db";
import type pg from "pg";
import type { BotRunner } from "./runner.ts";

/** The bots to wake: live durable tasks, no live lease. Read in the system scope, as it spans every account. */
export async function botsToRecover(pool: pg.Pool, limit = 100): Promise<{ botId: string; accountId: string }[]> {
	const { rows } = await asSystem(pool, "recovery scan", (db) =>
		db.query<{ storage_key: string; account_id: string }>(
			`SELECT s.storage_key, s.account_id FROM durable_storages s
			 WHERE s.storage_key LIKE 'bot:%'
			   AND EXISTS (SELECT 1 FROM durable_tasks t WHERE t.storage_key = s.storage_key AND t.status <> 'terminal')
			   AND NOT EXISTS (SELECT 1 FROM leases l WHERE l.key = s.storage_key AND l.expires_at > clock_timestamp())
			 ORDER BY s.storage_key LIMIT $1`,
			[limit],
		),
	);
	return rows.map((row) => ({ botId: row.storage_key.slice("bot:".length), accountId: row.account_id }));
}

/** Wakes every bot found by `botsToRecover`. Returns the ones this process took. */
export async function recoverBots(pool: pg.Pool, runner: BotRunner): Promise<string[]> {
	const taken: string[] = [];
	for (const { botId, accountId } of await botsToRecover(pool)) {
		const outcome = await runner.wake(botId, accountId).catch((error: unknown) => {
			console.error(`recovery: bot ${botId} did not wake`, error);
			return undefined;
		});
		if (outcome?.where === "here") taken.push(botId);
	}
	return taken;
}

/** Runs `recoverBots` now and every `everyMs` (30 s) until stopped. */
export function startRecovery(pool: pg.Pool, runner: BotRunner, everyMs = 30_000): () => void {
	let stopped = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const pass = async () => {
		if (stopped) return;
		await recoverBots(pool, runner).catch((error: unknown) => console.error("recovery pass failed", error));
		if (!stopped) timer = setTimeout(pass, everyMs);
	};
	void pass();
	return () => {
		stopped = true;
		if (timer) clearTimeout(timer);
	};
}
