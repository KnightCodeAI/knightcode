// Small account documents kept as JSON, for state no richer store owns: the profile, the sidebar's sections and
// per-bot flags, onboarding and the like. Each document is read whole and written whole; none grows without bound.
// Copied from the Worker's user/docs.ts. One change of substance: the object was single-threaded between awaits, so
// read-change-write could not interleave; here `updateDoc` locks the document's row for the transaction it runs in.
import type { Sql } from "@knightcode/bots-ports";

export async function readDoc<T>(sql: Sql, accountId: string, key: string, fallback: () => T): Promise<T> {
	const { rows } = await sql.query<{ value: T }>("SELECT value FROM account_docs WHERE account_id = $1 AND key = $2", [
		accountId,
		key,
	]);
	return rows[0] ? rows[0].value : fallback();
}

export async function writeDoc<T>(sql: Sql, accountId: string, key: string, value: T): Promise<T> {
	await sql.query(
		"INSERT INTO account_docs (account_id, key, value) VALUES ($1, $2, $3::jsonb) ON CONFLICT (account_id, key) DO UPDATE SET value = excluded.value",
		[accountId, key, JSON.stringify(value)],
	);
	return value;
}

/**
 * Reads, changes and writes one document. Locks its row first (creating it from `fallback` when absent), so two
 * concurrent changes of one document apply one after the other. Call inside the transaction the change belongs to.
 */
export async function updateDoc<T>(
	sql: Sql,
	accountId: string,
	key: string,
	fallback: () => T,
	change: (value: T) => T | void,
): Promise<T> {
	await sql.query(
		"INSERT INTO account_docs (account_id, key, value) VALUES ($1, $2, $3::jsonb) ON CONFLICT (account_id, key) DO NOTHING",
		[accountId, key, JSON.stringify(fallback())],
	);
	const { rows } = await sql.query<{ value: T }>(
		"SELECT value FROM account_docs WHERE account_id = $1 AND key = $2 FOR UPDATE",
		[accountId, key],
	);
	const current = rows[0]!.value;
	const next = change(current) ?? current;
	return writeDoc(sql, accountId, key, next);
}
