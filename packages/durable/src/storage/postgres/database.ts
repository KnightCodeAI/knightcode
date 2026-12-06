/** A value a Postgres statement binds: what the adapter sends, encoded by the driver the host chooses. */
export type PostgresValue = null | number | string | boolean;

/**
 * The SQL a storage needs from a Postgres driver. `query` runs one statement with `$1`-style bindings and resolves with
 * its rows; numbers come back as strings for `bigint` columns, which the adapter converts. A host adapts its driver
 * (node-postgres, postgres.js, a pool) to this, so durable carries no driver of its own.
 */
export interface PostgresExecutor {
	query<T extends object>(sql: string, params?: readonly PostgresValue[]): Promise<readonly T[]>;
}

/**
 * A Postgres connection source. `transaction` runs `callback` in one transaction on one connection and commits when it
 * resolves; when it rejects, it rolls back and rejects with that same error, or with another error when the rollback
 * failed, so a caller never mistakes a failed rollback for one that happened. `close` releases what the storage holds
 * and is called once, by `PostgresStorage.close`.
 */
export interface PostgresDatabase extends PostgresExecutor {
	transaction<T>(callback: (transaction: PostgresExecutor) => Promise<T>): Promise<T>;
	close(): Promise<void>;
}
