// The SQL that bots-core's topics run on, without naming a driver: one statement with `$1`-style bindings, rows back.
// bots-core receives an executor already scoped (an account's transaction, or the system scope) from the adapters;
// it never opens connections, reads the environment or chooses who it acts for.

/** A value a statement binds. */
export type SqlValue = null | number | string | boolean;

/** Runs one statement. `rowCount` is what it inserted, updated or deleted, for statements that report it. */
export interface Sql {
	query<T extends object>(sql: string, params?: readonly SqlValue[]): Promise<{ rows: T[]; rowCount: number | null }>;
}

/**
 * Scoped transactions: `account(id, work)` acts for one account (row-level security), `system(label, work)` in the
 * audited system scope that spans accounts, for what runs before an account is known (sign-in, routing).
 */
export interface Database {
	account<T>(accountId: string, work: (sql: Sql) => Promise<T>): Promise<T>;
	system<T>(label: string, work: (sql: Sql) => Promise<T>): Promise<T>;
}
