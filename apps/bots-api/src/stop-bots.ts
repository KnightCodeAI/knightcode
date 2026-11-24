// Stopping every bot of an account before its rows are deleted: each bot is woken where it runs and told to stop, then
// its lease is taken here, which succeeds only once no process runs it; holding it while the rows go means no run
// writes after them. A bot whose lease another process keeps renewing is waited for, up to a deadline.
import { type BotRunner, wakeRun } from "@knightcode/bots-adapters";
import { inAccount, LeaseHeldError, topics, withLease } from "@knightcode/bots-db";
import type pg from "pg";

const DEADLINE_MS = 60_000;

/** Waits until no bot of `accountId` runs anywhere. Call after the tombstone is written. */
export async function stopAccountBots(pool: pg.Pool, runner: BotRunner, accountId: string): Promise<void> {
	const { rows } = await inAccount(pool, accountId, (db) => db.query<{ id: string }>("SELECT id FROM bots WHERE account_id = $1", [accountId]));
	const deadline = Date.now() + DEADLINE_MS;
	const free = (id: string) =>
		withLease(pool, topics.bot(id), { ttlMs: 5_000 }, async () => true).catch((error: unknown) => {
			if (error instanceof LeaseHeldError) return false;
			throw error;
		});
	// All at once: a bot that runs closes only after its idle time, so one at a time an account with many bots would
	// pass the deadline. A bot no process holds is not woken just to be told to stop.
	await Promise.all(
		rows.map(async ({ id }) => {
			if (await free(id)) return;
			await wakeRun(pool, runner, accountId, id, { kind: "stop", requestId: crypto.randomUUID() }).catch(() => undefined);
			// The bot running here closes when told to stop and its idle time passes; the lease is free once it has.
			while (!(await free(id))) {
				if (Date.now() > deadline) throw new Error(`bot ${id} is still running; deletion stopped`);
				await new Promise((resolve) => setTimeout(resolve, 250));
			}
		}),
	);
}
