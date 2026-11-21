// "Connect to KnightCode Bots" (spec section 4): the desktop app runs a fresh sign-in per provider and hands the cloud
// the result with a one-time enrollment token: good for ten minutes, for one provider, used once. Copied from the
// Worker's user/enrollment.ts; its edge changed from the user object's SQLite to the account's Postgres scope.
import type { Sql } from "@knightcode/bots-ports";
import { randomToken, sha256 } from "../auth/util.ts";

const ENROLLMENT_TTL_MS = 10 * 60 * 1000;

/** A new token for `provider`. Runs in the account's scope. */
export async function beginEnrollment(
	sql: Sql,
	accountId: string,
	provider: string,
): Promise<{ token: string; expiresAt: number }> {
	const token = randomToken(32);
	const expiresAt = Date.now() + ENROLLMENT_TTL_MS;
	await sql.query("DELETE FROM enrollments WHERE expires_at <= $1", [Date.now()]);
	await sql.query("INSERT INTO enrollments (token_hash, account_id, provider, expires_at) VALUES ($1, $2, $3, $4)", [
		await sha256(token),
		accountId,
		provider,
		expiresAt,
	]);
	return { token, expiresAt };
}

/** The provider the token was issued for, spending the token; undefined for an unknown, used or expired one. */
export async function spendEnrollment(sql: Sql, token: string): Promise<string | undefined> {
	const { rows } = await sql.query<{ provider: string; expires_at: string }>(
		"DELETE FROM enrollments WHERE token_hash = $1 RETURNING provider, expires_at",
		[await sha256(token)],
	);
	const row = rows[0];
	if (!row || Number(row.expires_at) <= Date.now()) return undefined;
	return row.provider;
}
