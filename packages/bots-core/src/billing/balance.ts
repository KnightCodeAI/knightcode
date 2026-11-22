// Credits, reservations and the spending limit (spec section 16). Billable work reserves before it starts and settles
// idempotently, releasing what it did not use, so the spending limit holds within one increment. Every change is
// journaled (`billing_journal`) in the same transaction as the change itself. Copied from the Worker's user/balance.ts
// and user/journal.ts; their edge changed from the user object's SQLite (where nothing interleaved) to the account's
// Postgres scope, where the balance row is locked for each change, so two processes reserving at once cannot both
// spend the same credit.
import type { Sql } from "@knightcode/bots-ports";

export type MeteredKind = "computer" | "composio" | "bank";

/**
 * Cents of cost per unit (credits are cents of cost; payments convert at cost x 1.1, plans.ts): a computer unit is a
 * 5-minute block of awake time, a Composio unit one call past the plan's allowance, a bank unit one linked account for
 * a month. Dated placeholders until the beta measures real cost (spec section 16: "a dated cost table the beta fills
 * in").
 */
export const COST_TABLE = { dated: "2026-11-02", computer: 2, composio: 1, bank: 50 } as const;

export const unitCost = (kind: MeteredKind): number => COST_TABLE[kind];

export interface Reservation {
	id: string;
	kind: MeteredKind;
	units: number;
	cents: number;
	createdAt: number;
}

export interface Balance {
	/** Credits held, in cents, including what open reservations hold. */
	credits: number;
	/** Held by open reservations. */
	reserved: number;
	/** Spent this calendar month (UTC), in cents. */
	spent: number;
	/** The owner's monthly spending limit in cents, or null for none. */
	limit: number | null;
}

/** One change in the journal: its key is unique per account, so a replay never records it twice. */
export interface JournalEntry {
	/** "settle:<reservation>", "grant:<payment>"... */
	key: string;
	kind: "reserve" | "settle" | "grant" | "refund" | "limit";
	cents: number;
	ref: string;
}

/** The account's balance as it stands. Runs in the account's scope. */
export async function balance(sql: Sql, accountId: string): Promise<Balance> {
	const current = await state(sql, accountId);
	return {
		credits: current.credits,
		reserved: await reservedCents(sql),
		spent: current.spent,
		limit: current.spend_limit,
	};
}

/**
 * Holds `units` of `kind` before the work starts, or "insufficient" when the credits not already held, or the room left
 * under the spending limit, cannot cover them.
 */
export async function reserve(
	sql: Sql,
	accountId: string,
	kind: MeteredKind,
	units: number,
): Promise<Reservation | "insufficient"> {
	if (!Number.isInteger(units) || units < 1) throw new Error("units must be a positive whole number");
	const cents = unitCost(kind) * units;
	const current = await state(sql, accountId);
	const held = await reservedCents(sql);
	if (current.credits - held < cents) return "insufficient";
	if (current.spend_limit !== null && current.spent + held + cents > current.spend_limit) return "insufficient";
	const reservation: Reservation = { id: `res_${crypto.randomUUID()}`, kind, units, cents, createdAt: Date.now() };
	await sql.query(
		"INSERT INTO reservations (id, account_id, kind, units, cents, state, created_at) VALUES ($1, $2, $3, $4, $5, 'open', $6)",
		[reservation.id, accountId, kind, units, cents, reservation.createdAt],
	);
	await journal(sql, accountId, { key: `reserve:${reservation.id}`, kind: "reserve", cents, ref: reservation.id });
	return reservation;
}

/** Charges what was used (at most what was held) and releases the rest. Settling twice changes nothing. */
export async function settle(sql: Sql, accountId: string, reservationId: string, usedUnits: number): Promise<void> {
	await state(sql, accountId);
	const { rows } = await sql.query<{ kind: MeteredKind; cents: number; state: string }>(
		"SELECT kind, cents, state FROM reservations WHERE id = $1 FOR UPDATE",
		[reservationId],
	);
	const reservation = rows[0];
	if (!reservation || reservation.state !== "open") return;
	const used = Math.min(reservation.cents, Math.max(0, Math.ceil(usedUnits)) * unitCost(reservation.kind));
	await sql.query("UPDATE reservations SET state = 'settled', used = $1 WHERE id = $2", [used, reservationId]);
	await sql.query("UPDATE balances SET credits = credits - $1, spent = spent + $1 WHERE account_id = $2", [
		used,
		accountId,
	]);
	await journal(sql, accountId, { key: `settle:${reservationId}`, kind: "settle", cents: used, ref: reservationId });
}

/** Adds credit once per `key` (a payment's id); true when this call added it (false for a replay). */
export async function grantCredits(sql: Sql, accountId: string, cents: number, key: string): Promise<boolean> {
	if (!Number.isInteger(cents) || cents <= 0) throw new Error("a grant is a positive number of cents");
	await state(sql, accountId);
	const inserted = await sql.query(
		"INSERT INTO credit_grants (account_id, key, cents, at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
		[accountId, key, cents, Date.now()],
	);
	if (inserted.rowCount === 0) return false;
	await sql.query("UPDATE balances SET credits = credits + $1 WHERE account_id = $2", [cents, accountId]);
	await journal(sql, accountId, { key: `grant:${key}`, kind: "grant", cents, ref: key });
	return true;
}

/** Takes refunded credit back once per `key`; the balance may go below zero, which stops metered work until topped up. */
export async function revokeCredits(sql: Sql, accountId: string, cents: number, key: string): Promise<void> {
	if (!Number.isInteger(cents) || cents <= 0) throw new Error("a refund is a positive number of cents");
	await state(sql, accountId);
	const inserted = await sql.query(
		"INSERT INTO credit_grants (account_id, key, cents, at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
		[accountId, key, -cents, Date.now()],
	);
	if (inserted.rowCount === 0) return;
	await sql.query("UPDATE balances SET credits = credits - $1 WHERE account_id = $2", [cents, accountId]);
	await journal(sql, accountId, { key: `refund:${key}`, kind: "refund", cents, ref: key });
}

/** Sets the monthly spending limit in cents, or none. */
export async function setSpendingLimit(sql: Sql, accountId: string, cents: number | null): Promise<void> {
	if (cents !== null && (!Number.isInteger(cents) || cents < 0)) throw new Error("a limit is zero or more cents");
	await state(sql, accountId);
	await sql.query("UPDATE balances SET spend_limit = $1 WHERE account_id = $2", [cents, accountId]);
	await journal(sql, accountId, { key: `limit:${crypto.randomUUID()}`, kind: "limit", cents: cents ?? -1, ref: "" });
}

const month = (at = Date.now()) => new Date(at).toISOString().slice(0, 7);

type State = { credits: number; spent: number; month: string; spend_limit: number | null };

/**
 * The balance row, created on first use and locked for the transaction, so changes to one account's balance apply one
 * after the other. A new month starts spending from zero.
 */
async function state(sql: Sql, accountId: string): Promise<State> {
	await sql.query("INSERT INTO balances (account_id, month) VALUES ($1, $2) ON CONFLICT DO NOTHING", [
		accountId,
		month(),
	]);
	const { rows } = await sql.query<State>(
		"SELECT credits, spent, month, spend_limit FROM balances WHERE account_id = $1 FOR UPDATE",
		[accountId],
	);
	const current = rows[0]!;
	if (current.month === month()) return current;
	await sql.query("UPDATE balances SET spent = 0, month = $1 WHERE account_id = $2", [month(), accountId]);
	return { ...current, spent: 0, month: month() };
}

async function reservedCents(sql: Sql): Promise<number> {
	const { rows } = await sql.query<{ total: string | null }>(
		"SELECT SUM(cents) AS total FROM reservations WHERE state = 'open'",
	);
	return Number(rows[0]?.total ?? 0);
}

/** Records `entry` in the journal; its key is unique per account, so recording it again changes nothing. */
async function journal(sql: Sql, accountId: string, entry: JournalEntry): Promise<void> {
	await sql.query(
		"INSERT INTO billing_journal (account_id, entry_key, kind, cents, ref, created_at) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING",
		[accountId, entry.key, entry.kind, entry.cents, entry.ref, Date.now()],
	);
}
