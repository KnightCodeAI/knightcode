// Row-level security scopes: every request and job runs its queries in a transaction that names the account it acts
// for, or in the audited system scope. Policies on account tables compare `account_id` with `app_account_id()` or
// accept `app_system()` (prisma/migrations/0001_init); a transaction that sets neither sees no rows.
import type pg from "pg";

/** A transaction's queries. Only the client of an open scope; never kept after the scope's callback settles. */
export type ScopedClient = Pick<pg.PoolClient, "query">;

/** Runs `work` in one transaction acting for `accountId`. Commits when it resolves, rolls back when it rejects. */
export function inAccount<T>(pool: pg.Pool, accountId: string, work: (client: ScopedClient) => Promise<T>): Promise<T> {
	if (accountId === "") throw new Error("inAccount needs an account id");
	return inTransaction(pool, [["app.account_id", accountId]], work);
}

/**
 * Runs `work` in one transaction in the system scope, which row-level security lets read and write every account's
 * rows: webhooks routed before an account is known, recovery scans, tombstones. `label` says why, and is logged.
 */
export function asSystem<T>(pool: pg.Pool, label: string, work: (client: ScopedClient) => Promise<T>): Promise<T> {
	if (label.trim() === "") throw new Error("asSystem needs a label");
	console.info(`system scope: ${label}`);
	return inTransaction(pool, [["app.system", "on"]], work);
}

async function inTransaction<T>(
	pool: pg.Pool,
	settings: [string, string][],
	work: (client: ScopedClient) => Promise<T>,
): Promise<T> {
	const client = await pool.connect();
	// A connection whose rollback failed is broken: it is destroyed instead of going back to the pool.
	let broken: Error | undefined;
	try {
		await client.query("BEGIN");
		// set_config(..., true) is SET LOCAL with a bound value: it ends with the transaction.
		for (const [name, value] of settings) await client.query("SELECT set_config($1, $2, true)", [name, value]);
		const result = await work(client);
		await client.query("COMMIT");
		return result;
	} catch (error) {
		try {
			await client.query("ROLLBACK");
		} catch (rollbackError) {
			broken = rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError));
		}
		throw error;
	} finally {
		client.release(broken);
	}
}
