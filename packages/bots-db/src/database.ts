// The `Database` port of bots-ports over a pg pool: each call runs in one row-level-security scope (an account's
// transaction, or the audited system scope), so bots-core's topics receive a scoped `Sql` and never pick their scope.
import type { Database as ScopedDatabase, Sql } from "@knightcode/bots-ports";
import type pg from "pg";
import { asSystem, inAccount, type ScopedClient } from "./scope.ts";

/** The port over `pool`. */
export function scopedDatabase(pool: pg.Pool): ScopedDatabase {
	return {
		account: (accountId, work) => inAccount(pool, accountId, (client) => work(sqlOf(client))),
		system: (label, work) => asSystem(pool, label, (client) => work(sqlOf(client))),
	};
}

function sqlOf(client: ScopedClient): Sql {
	return {
		async query<T extends object>(text: string, params: readonly (null | number | string | boolean)[] = []) {
			const result = await client.query<T>(text, [...params]);
			return { rows: result.rows, rowCount: result.rowCount };
		},
	};
}
