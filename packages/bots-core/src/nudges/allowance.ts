// The automatic preparation allowance (The reference project's monthly allowance with a reservation per request): before each model
// request of preparation, its maximum cost is reserved under the account's lock, so parallel requests of several bots
// cannot spend the same remainder; the real cost replaces the reservation once the request ends. A request that does
// not fit, or arrives while preparation is paused, does not run.
import type { Sql } from "@knightcode/bots-ports";
import { preparationSettings } from "./settings.ts";

/** A model's prices, in US dollars per million tokens, with its pricing tiers. */
export interface Prices {
	input: number;
	output: number;
	cacheRead?: number;
	cacheWrite?: number;
	tiers?: readonly { input: number; output: number; cacheRead?: number; cacheWrite?: number }[];
}

/** What a reservation holds until it is settled. */
export interface Reservation {
	month: string;
	usd: number;
}

/** "YYYY-MM" (UTC) of `at`. */
export const monthOf = (at = Date.now()) => new Date(at).toISOString().slice(0, 7);

/**
 * The most a request can cost: every input character as a token at the dearest input rate (cache writes included),
 * plus the model's whole output budget at the dearest output rate. Deliberately high: the allowance must hold.
 */
export function maxRequestCost(prices: Prices, inputChars: number, maxOutputTokens: number): number {
	const rates = [prices, ...(prices.tiers ?? [])];
	const input = Math.max(...rates.map((rate) => Math.max(rate.input, rate.cacheWrite ?? 0)));
	const output = Math.max(...rates.map((rate) => rate.output));
	return (inputChars * input + maxOutputTokens * output) / 1_000_000;
}

/**
 * Reserves `usd` against this month's allowance, under the account's spend row lock. Undefined when preparation is
 * paused or the reservation does not fit. Runs in the account's scope, inside its transaction.
 */
export async function reserveSpend(
	sql: Sql,
	accountId: string,
	usd: number,
	now = Date.now(),
): Promise<Reservation | undefined> {
	const month = monthOf(now);
	await sql.query("INSERT INTO nudge_spend (account_id, month) VALUES ($1, $2) ON CONFLICT DO NOTHING", [
		accountId,
		month,
	]);
	const { rows } = await sql.query<{ reserved: string; spent: string }>(
		"SELECT reserved, spent FROM nudge_spend WHERE account_id = $1 AND month = $2 FOR UPDATE",
		[accountId, month],
	);
	const settings = await preparationSettings(sql, accountId);
	if (settings.paused) return undefined;
	if (Number(rows[0]!.reserved) + Number(rows[0]!.spent) + usd > settings.allowanceUsd) return undefined;
	await sql.query("UPDATE nudge_spend SET reserved = reserved + $3 WHERE account_id = $1 AND month = $2", [
		accountId,
		month,
		usd,
	]);
	return { month, usd };
}

/** Replaces a reservation with what the request really cost. Runs in the account's scope. */
export async function settleSpend(
	sql: Sql,
	accountId: string,
	reservation: Reservation,
	costUsd: number,
): Promise<void> {
	await sql.query(
		"UPDATE nudge_spend SET reserved = GREATEST(0, reserved - $3), spent = spent + $4 WHERE account_id = $1 AND month = $2",
		[accountId, reservation.month, reservation.usd, Math.max(0, costUsd)],
	);
}

/** What preparation spent and still holds reserved this month, in US dollars. Runs in the account's scope. */
export async function spentThisMonth(sql: Sql, accountId: string, now = Date.now()): Promise<number> {
	const { rows } = await sql.query<{ total: string }>(
		"SELECT reserved + spent AS total FROM nudge_spend WHERE account_id = $1 AND month = $2",
		[accountId, monthOf(now)],
	);
	return Number(rows[0]?.total ?? 0);
}
