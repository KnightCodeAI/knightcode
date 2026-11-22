// Spending approvals (spec section 22): every purchase needs a card showing merchant, amount and item, confirmed with
// the owner's passkey. The passkey's challenge is the approval's digest (UTF-8 bytes), so an assertion made for any
// other action is refused. Per-bot limits (per purchase and per month) refuse anything above them without a card.
// Completed purchases are recorded; the wallet the owner linked is the account's. Copied from the Worker's
// payments/spend-approvals.ts and the user object's payments, setSpendLimits, spendCheck, spendCommit, purchaseCancel
// and walletCustomer; their edge changed to the account's Postgres scope. The signature check itself needs the WebAuthn
// library, so it is the caller's (bots-adapters), after `challengeMatches`.
import type { Payments, SpendLimit } from "@knightcode/bots-protocol";
import type { Sql } from "@knightcode/bots-ports";
import { base64url, fromBase64url } from "../auth/util.ts";
import { readDoc, writeDoc } from "../account/docs.ts";
import { billingState } from "../billing/billing.ts";
import { paymentsAvailable, type Purchase } from "./link.ts";

type LimitCheck = { ok: true } | { ok: false; reason: string };

/** Sets one bot's limits, in cents. */
export async function setLimit(
	sql: Sql,
	accountId: string,
	botId: string,
	limit: { perPurchase: number; perMonth: number },
): Promise<void> {
	await sql.query(
		`INSERT INTO spend_limits (account_id, bot_id, per_purchase, per_month) VALUES ($1, $2, $3, $4)
		 ON CONFLICT (bot_id) DO UPDATE SET per_purchase = excluded.per_purchase, per_month = excluded.per_month`,
		[accountId, botId, Math.max(0, Math.round(limit.perPurchase)), Math.max(0, Math.round(limit.perMonth))],
	);
}

/** Refused above the bot's limits, before any card or approval exists. A bot with no limits set may not buy. */
export async function checkLimits(sql: Sql, botId: string, amount: number, now = Date.now()): Promise<LimitCheck> {
	const { rows } = await sql.query<{ per_purchase: number; per_month: number }>(
		"SELECT per_purchase, per_month FROM spend_limits WHERE bot_id = $1",
		[botId],
	);
	const limit = rows[0];
	if (!limit)
		return { ok: false, reason: "This bot has no spending limits yet; the owner sets them in Settings, Payments." };
	if (amount > limit.per_purchase)
		return { ok: false, reason: `Above this bot's limit of ${limit.per_purchase / 100} per purchase.` };
	const { rows: spent } = await sql.query<{ total: string | null }>(
		"SELECT SUM(amount) AS total FROM purchases WHERE bot_id = $1 AND at >= $2",
		[botId, monthStart(now)],
	);
	if (Number(spent[0]?.total ?? 0) + amount > limit.per_month)
		return { ok: false, reason: `Above this bot's monthly limit of ${limit.per_month / 100}.` };
	return { ok: true };
}

/**
 * Checks the bot's limits and holds the amount in one step: the bot's limits row is locked first, so approvals answered
 * at once on two processes cannot both spend past a limit. The purchase's record, or why it was refused.
 */
export async function spendCommit(
	sql: Sql,
	accountId: string,
	botId: string,
	purchase: Purchase,
	approvalId: string,
): Promise<{ ok: true; id: string } | { ok: false; reason: string }> {
	await sql.query("SELECT 1 FROM spend_limits WHERE bot_id = $1 FOR UPDATE", [botId]);
	const limits = await checkLimits(sql, botId, purchase.amount);
	if (!limits.ok) return limits;
	const id = `buy_${crypto.randomUUID()}`;
	await sql.query(
		"INSERT INTO purchases (id, account_id, bot_id, merchant, amount, currency, item, approval_id, at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
		[
			id,
			accountId,
			botId,
			purchase.merchant,
			purchase.amount,
			purchase.currency,
			purchase.item,
			approvalId,
			Date.now(),
		],
	);
	return { ok: true, id };
}

/** Records the id the payments provider gave the purchase's credential. */
export async function purchaseIssued(sql: Sql, id: string, credentialId: string): Promise<void> {
	await sql.query("UPDATE purchases SET credential_id = $1 WHERE id = $2", [credentialId, id]);
}

/** The purchase `approvalId` approved for `botId` and the id of its credential; undefined when there is none. */
export async function approvedPurchase(
	sql: Sql,
	botId: string,
	approvalId: string,
): Promise<{ purchase: Purchase; credentialId: string } | undefined> {
	const { rows } = await sql.query<Purchase & { credential_id: string }>(
		"SELECT merchant, amount, currency, item, credential_id FROM purchases WHERE bot_id = $1 AND approval_id = $2 AND credential_id IS NOT NULL",
		[botId, approvalId],
	);
	const row = rows[0];
	if (!row) return undefined;
	return {
		purchase: { merchant: row.merchant, amount: row.amount, currency: row.currency, item: row.item },
		credentialId: row.credential_id,
	};
}

/** A held purchase whose credential was refused: the amount is free again. */
export async function purchaseCancel(sql: Sql, id: string): Promise<void> {
	await sql.query("DELETE FROM purchases WHERE id = $1", [id]);
}

/** The settings screen's payments: offered here or not, a wallet linked or not, and each bot's limits (dollars). */
export async function paymentsView(sql: Sql, accountId: string, countries: string | undefined): Promise<Payments> {
	const { rows } = await sql.query<{ bot_id: string; per_purchase: number; per_month: number }>(
		"SELECT bot_id, per_purchase, per_month FROM spend_limits ORDER BY bot_id",
	);
	return {
		available: paymentsAvailable(countries, (await billingState(sql, accountId)).country),
		linked: (await walletCustomer(sql, accountId)) !== undefined,
		limits: rows.map((row) => ({
			botId: row.bot_id,
			perPurchase: row.per_purchase / 100,
			perMonth: row.per_month / 100,
		})),
	};
}

/** Replaces every bot's limits with `limits` (dollars). */
export async function setSpendLimits(sql: Sql, accountId: string, limits: readonly SpendLimit[]): Promise<void> {
	await sql.query("DELETE FROM spend_limits");
	for (const limit of limits)
		await setLimit(sql, accountId, limit.botId, {
			perPurchase: limit.perPurchase * 100,
			perMonth: limit.perMonth * 100,
		});
}

/** The wallet the owner linked, which bots' purchases draw on. */
export async function walletCustomer(sql: Sql, accountId: string): Promise<string | undefined> {
	return (await readDoc<{ customerId: string } | null>(sql, accountId, "wallet", () => null))?.customerId;
}

/** Records the wallet the owner linked. */
export async function setWallet(sql: Sql, accountId: string, customerId: string): Promise<void> {
	await writeDoc(sql, accountId, "wallet", { customerId });
}

/** The WebAuthn challenge for a spending approval: the approval's digest as UTF-8 bytes, base64url. */
export const spendChallenge = (digest: string) => base64url(new TextEncoder().encode(digest));

/**
 * Whether `assertion` was made for exactly this approval: its client data's challenge must be the approval's digest.
 * Checked before any key is looked up; the signature is checked after. Returns the passkey id it names.
 */
export function challengeMatches(assertion: unknown, digest: string): string | undefined {
	const given = assertion as { id?: unknown; response?: { clientDataJSON?: unknown } } | undefined;
	if (typeof given?.id !== "string" || typeof given.response?.clientDataJSON !== "string") return undefined;
	try {
		const data = JSON.parse(new TextDecoder().decode(fromBase64url(given.response.clientDataJSON))) as {
			challenge?: string;
		};
		return data.challenge === spendChallenge(digest) ? given.id : undefined;
	} catch {
		return undefined;
	}
}

const monthStart = (now: number) => {
	const date = new Date(now);
	return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
};
