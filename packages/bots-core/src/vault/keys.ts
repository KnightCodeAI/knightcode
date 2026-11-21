// The key-encryption key and each account's data key (spec section 21). The KEK is ENCRYPTION_KEY, 32 bytes base64,
// read by the composition root (the Worker read it from Secrets Store, or TEST_KEK in tests). Each account's data key
// is created on first use and stored wrapped by the KEK in `account_keys`; the first stored key wins, so two processes
// creating one at once agree. Copied from the Worker's env.ts getKek and UserObject #key.
import type { Sql } from "@knightcode/bots-ports";
import { createDataKey, unwrapDataKey } from "./envelope.ts";

/** The AES-KW key-encryption key from 32 bytes, base64. Throws on any other length. */
export async function importKek(base64: string): Promise<CryptoKey> {
	const raw = Uint8Array.from(atob(base64.trim()), (c) => c.charCodeAt(0));
	if (raw.length !== 32) throw new Error("ENCRYPTION_KEY must be 32 bytes, base64");
	return crypto.subtle.importKey("raw", raw, "AES-KW", false, ["wrapKey", "unwrapKey"]);
}

/** The account's data key, created and stored on first use. Runs in the account's scope. */
export async function accountDataKey(sql: Sql, kek: CryptoKey, accountId: string): Promise<CryptoKey> {
	const stored = await wrappedKey(sql, accountId);
	if (stored) return unwrapDataKey(kek, stored);
	const { wrapped } = await createDataKey(kek);
	// Another process may have stored one meanwhile; the first stored key wins.
	await sql.query(
		"INSERT INTO account_keys (account_id, wrapped, created_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
		[accountId, wrapped, Date.now()],
	);
	return unwrapDataKey(kek, (await wrappedKey(sql, accountId))!);
}

async function wrappedKey(sql: Sql, accountId: string): Promise<string | undefined> {
	const { rows } = await sql.query<{ wrapped: string }>("SELECT wrapped FROM account_keys WHERE account_id = $1", [
		accountId,
	]);
	return rows[0]?.wrapped;
}
