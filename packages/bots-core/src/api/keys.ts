// The owner's API keys: scripts and other agents reach the account's bots with one (spec: bots from scripts and other
// agents). A key is shown once when it is made; only its SHA-256 and its last four characters are kept. A key reads
// ('read': list bots, read chats and work) or also sends work ('work'); it may be limited to some bots, and what it
// sends may count as outside text instead of the owner's own words. A key never answers a card or an approval and
// never reads a credential: those stay with the owner in the app.
import type { ApiKey } from "@knightcode/bots-protocol";
import type { Database, Sql } from "@knightcode/bots-ports";
import { randomToken, sha256 } from "../auth/util.ts";

/** Every key starts so, which tells a leaked key apart from other secrets in a scan. */
export const API_KEY_PREFIX = "kcb_";
/** At most this many live keys per account. */
export const API_KEYS_MAX = 20;
/** A key's latest use is written at most this often. */
const USED_EVERY_MS = 60_000;

export type ApiScope = ApiKey["scope"];

/** Who a request with a key acts for. */
export interface KeyPrincipal {
	accountId: string;
	keyId: string;
	name: string;
	scope: ApiScope;
	/** What it sends is outside text, not the owner's own words. */
	outside: boolean;
	/** The bots it reaches; undefined for every bot. */
	bots?: string[];
}

export class ApiKeyError extends Error {
	readonly code: "invalid" | "full" | "not_found";
	constructor(code: ApiKeyError["code"], message: string) {
		super(message);
		this.code = code;
	}
}

type Row = {
	id: string;
	name: string;
	hint: string;
	scope: ApiScope;
	outside: boolean;
	bots: string[] | null;
	created_at: string;
	last_used_at: string | null;
};

const entity = (row: Row): ApiKey => ({
	id: row.id,
	name: row.name,
	hint: row.hint,
	scope: row.scope,
	outside: row.outside,
	...(row.bots ? { bots: row.bots } : {}),
	createdAt: Number(row.created_at),
	...(row.last_used_at ? { lastUsedAt: Number(row.last_used_at) } : {}),
});

/** A new key; `key` is returned this once and stored nowhere. Runs in the account's scope. */
export async function createApiKey(
	sql: Sql,
	accountId: string,
	input: { name: string; scope: ApiScope; outside?: boolean; bots?: string[] },
	now = Date.now(),
): Promise<{ key: string; apiKey: ApiKey }> {
	const name = input.name.trim().slice(0, 60);
	if (!name) throw new ApiKeyError("invalid", "Give the key a name, such as the script or agent that uses it.");
	if (input.scope !== "read" && input.scope !== "work") throw new ApiKeyError("invalid", "A key reads or sends work.");
	const bots = input.bots?.length ? [...new Set(input.bots)].slice(0, 100) : undefined;
	if (bots) {
		const { rows } = await sql.query<{ id: string }>(
			"SELECT id FROM bots WHERE account_id = $1 AND id IN (SELECT jsonb_array_elements_text($2::jsonb))",
			[accountId, JSON.stringify(bots)],
		);
		if (rows.length !== bots.length) throw new ApiKeyError("invalid", "One of those bots is not yours.");
	}
	const { rows: live } = await sql.query<{ count: string }>(
		"SELECT count(*) AS count FROM api_keys WHERE account_id = $1 AND revoked_at IS NULL",
		[accountId],
	);
	if (Number(live[0]?.count ?? 0) >= API_KEYS_MAX)
		throw new ApiKeyError("full", `You have ${API_KEYS_MAX} keys. Revoke one you no longer use first.`);
	const key = `${API_KEY_PREFIX}${randomToken(32)}`;
	const row: Row = {
		id: `key_${randomToken(9)}`,
		name,
		hint: key.slice(-4),
		scope: input.scope,
		outside: input.outside === true,
		bots: bots ?? null,
		created_at: String(now),
		last_used_at: null,
	};
	await sql.query(
		"INSERT INTO api_keys (id, account_id, name, key_hash, hint, scope, outside, bots, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
		[
			row.id,
			accountId,
			name,
			await sha256(key),
			row.hint,
			row.scope,
			row.outside,
			bots ? JSON.stringify(bots) : null,
			now,
		],
	);
	return { key, apiKey: entity(row) };
}

/** The account's live keys, newest first. Runs in the account's scope. */
export async function listApiKeys(sql: Sql): Promise<ApiKey[]> {
	const { rows } = await sql.query<Row>(
		"SELECT id, name, hint, scope, outside, bots, created_at, last_used_at FROM api_keys WHERE revoked_at IS NULL ORDER BY created_at DESC",
	);
	return rows.map(entity);
}

/** Revokes a key at once; requests with it are refused from the next one on. False when there was no such live key. */
export async function revokeApiKey(sql: Sql, id: string, now = Date.now()): Promise<ApiKey | undefined> {
	const { rows } = await sql.query<Row>(
		"UPDATE api_keys SET revoked_at = $2 WHERE id = $1 AND revoked_at IS NULL RETURNING id, name, hint, scope, outside, bots, created_at, last_used_at",
		[id, now],
	);
	return rows[0] ? entity(rows[0]) : undefined;
}

/** The bearer key a request carries, when it is one of ours. */
export function bearerKey(authorization: string | undefined | null): string | undefined {
	const token = /^Bearer (\S+)$/.exec(authorization ?? "")?.[1];
	return token?.startsWith(API_KEY_PREFIX) ? token : undefined;
}

/**
 * Who a key acts for, when it is live. Read in the system scope: the account is what this finds out. The key's latest
 * use is written at most once a minute.
 */
export async function keyPrincipal(db: Database, key: string, now = Date.now()): Promise<KeyPrincipal | undefined> {
	const hash = await sha256(key);
	const { rows } = await db.system("api key: read", (sql) =>
		sql.query<{
			id: string;
			account_id: string;
			name: string;
			scope: ApiScope;
			outside: boolean;
			bots: string[] | null;
			last_used_at: string | null;
		}>(
			"SELECT k.id, k.account_id, k.name, k.scope, k.outside, k.bots, k.last_used_at FROM api_keys k WHERE k.key_hash = $1 AND k.revoked_at IS NULL AND NOT EXISTS (SELECT 1 FROM deleted_accounts d WHERE d.account_id = k.account_id)",
			[hash],
		),
	);
	const row = rows[0];
	if (!row) return undefined;
	if (now - Number(row.last_used_at ?? 0) > USED_EVERY_MS)
		await db
			.system("api key: used", (sql) => sql.query("UPDATE api_keys SET last_used_at = $2 WHERE id = $1", [row.id, now]))
			.catch(() => undefined);
	return {
		accountId: row.account_id,
		keyId: row.id,
		name: row.name,
		scope: row.scope,
		outside: row.outside,
		...(row.bots ? { bots: row.bots } : {}),
	};
}

/** Whether the key reaches `botId`. */
export const keyReaches = (principal: KeyPrincipal, botId: string) => !principal.bots || principal.bots.includes(botId);
