// Account events through Postgres (a bot changed, started or finished work, replied): the process that made the
// change appends the event and signals the account's topic in one transaction; every API process with a socket of
// that account reads the events it has not sent. Events are kept for a few minutes only: a socket that reconnects
// reloads what it shows, as the UI does after any reconnect.
import type pg from "pg";
import { publish, topics } from "./fanout.ts";
import { inAccount } from "./scope.ts";

/** How long an event is kept for sockets that are a little behind. */
const KEEP_MS = 5 * 60_000;

/** Appends `event` for the account and signals it. `event` is the protocol's ServerEvent, as JSON. */
export async function appendAccountEvent(pool: pg.Pool, accountId: string, event: object): Promise<void> {
	await inAccount(pool, accountId, async (db) => {
		const { rows } = await db.query<{ seq: string }>(
			"INSERT INTO account_events (account_id, event, at) VALUES ($1, $2::jsonb, $3) RETURNING seq",
			[accountId, JSON.stringify(event), Date.now()],
		);
		await db.query("DELETE FROM account_events WHERE account_id = $1 AND at < $2", [accountId, Date.now() - KEEP_MS]);
		// NOTIFY is sent at commit, so a reader that hears it finds the row.
		await publish(db, { topic: topics.account(accountId), detail: rows[0]!.seq });
	});
}

/** The newest event's seq for the account (0 when none): a socket that connects now starts after it. */
export async function latestAccountEvent(pool: pg.Pool, accountId: string): Promise<number> {
	const { rows } = await inAccount(pool, accountId, (db) =>
		db.query<{ seq: string | null }>("SELECT max(seq) AS seq FROM account_events WHERE account_id = $1", [accountId]),
	);
	return Number(rows[0]?.seq ?? 0);
}

/** The account's events after `seq`, oldest first. */
export async function accountEventsSince(
	pool: pg.Pool,
	accountId: string,
	seq: number,
): Promise<{ seq: number; event: object }[]> {
	const { rows } = await inAccount(pool, accountId, (db) =>
		db.query<{ seq: string; event: object }>(
			"SELECT seq, event FROM account_events WHERE account_id = $1 AND seq > $2 ORDER BY seq",
			[accountId, seq],
		),
	);
	return rows.map((row) => ({ seq: Number(row.seq), event: row.event }));
}
