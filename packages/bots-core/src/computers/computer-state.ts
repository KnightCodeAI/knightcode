// A computer's stored state (spec sections 7 and 16): its values (state, why it stopped, the block of time it holds,
// when it woke, its provider's handle) and its holds (a bot run, the owner in control, a screen in view), which keep it
// awake; with none it sleeps after ten minutes, and after two hours awake only a run or control keeps it up. Copied
// from the Worker's ComputerObject (#get, #set, #leases, status, the hold and alarm arithmetic); its edge changed from
// the object's SQLite to `computer_meta` and `computer_holds` rows in the account's scope, named by the computer.
import type { Sql } from "@knightcode/bots-ports";

export const IDLE_MS = 10 * 60_000;
export const BLOCK_MS = 5 * 60_000;
/** A hold not renewed for this long is dropped (a run that died without releasing). */
export const HOLD_TTL_MS = 15 * 60_000;
/** Awake this long, the computer sleeps unless a bot run or the owner in control holds it; screens in view do not. */
export const MAX_AWAKE_MS = 2 * 60 * 60_000;

export type HoldKind = "run" | "control" | "viewer";
export type ComputerState = "stopped" | "running" | "maintenance";
export type SleepReason = "idle" | "spending_limit" | "uptime" | "provider";

export interface Hold {
	id: string;
	botId: string;
	kind: HoldKind;
	expiresAt: number;
}

/** One of the computer's values. */
export async function computerMeta(sql: Sql, computer: string, key: string): Promise<string | undefined> {
	const { rows } = await sql.query<{ value: string }>(
		"SELECT value FROM computer_meta WHERE computer = $1 AND key = $2",
		[computer, key],
	);
	return rows[0]?.value;
}

/** Sets one of the computer's values, or removes it (`undefined`). */
export async function setComputerMeta(
	sql: Sql,
	accountId: string,
	computer: string,
	key: string,
	value: string | undefined,
): Promise<void> {
	if (value === undefined) {
		await sql.query("DELETE FROM computer_meta WHERE computer = $1 AND key = $2", [computer, key]);
		return;
	}
	await sql.query(
		"INSERT INTO computer_meta (account_id, computer, key, value) VALUES ($1, $2, $3, $4) ON CONFLICT (computer, key) DO UPDATE SET value = excluded.value",
		[accountId, computer, key, value],
	);
}

/** The computer's state: stopped until it first starts. */
export async function computerState(sql: Sql, computer: string): Promise<ComputerState> {
	return ((await computerMeta(sql, computer, "state")) as ComputerState | undefined) ?? "stopped";
}

/** Its holds. */
export async function holdsOf(sql: Sql, computer: string): Promise<Hold[]> {
	const { rows } = await sql.query<{ id: string; bot_id: string; kind: HoldKind; expires_at: string }>(
		"SELECT id, bot_id, kind, expires_at FROM computer_holds WHERE computer = $1",
		[computer],
	);
	return rows.map((row) => ({ id: row.id, botId: row.bot_id, kind: row.kind, expiresAt: Number(row.expires_at) }));
}

/** A new hold for `botId`, counted as activity; it lapses after `ttlMs` unless renewed. */
export async function addHold(
	sql: Sql,
	accountId: string,
	computer: string,
	botId: string,
	kind: HoldKind,
	now: number,
	ttlMs = HOLD_TTL_MS,
): Promise<string> {
	const id = `hold_${crypto.randomUUID()}`;
	await sql.query(
		"INSERT INTO computer_holds (id, account_id, computer, bot_id, kind, expires_at) VALUES ($1, $2, $3, $4, $5, $6)",
		[id, accountId, computer, botId, kind, now + ttlMs],
	);
	await setComputerMeta(sql, accountId, computer, "last_active", String(now));
	return id;
}

/** Renews a hold; false when it lapsed or was dropped (the computer slept). Counted as activity. */
export async function renewHold(
	sql: Sql,
	accountId: string,
	computer: string,
	holdId: string,
	now: number,
): Promise<boolean> {
	const { rowCount } = await sql.query("UPDATE computer_holds SET expires_at = $1 WHERE id = $2", [
		now + HOLD_TTL_MS,
		holdId,
	]);
	await setComputerMeta(sql, accountId, computer, "last_active", String(now));
	return rowCount === 1;
}

/** Drops a hold, counted as activity (the idle time starts again from now). */
export async function dropHold(
	sql: Sql,
	accountId: string,
	computer: string,
	holdId: string,
	now: number,
): Promise<void> {
	await sql.query("DELETE FROM computer_holds WHERE id = $1", [holdId]);
	await setComputerMeta(sql, accountId, computer, "last_active", String(now));
}

/**
 * When the computer next needs looking at while it runs: the end of its block of time, each hold's expiry, and with no
 * holds the end of its idle time.
 */
export async function nextDue(sql: Sql, computer: string, idleMs: number, now: number): Promise<number | undefined> {
	if ((await computerState(sql, computer)) !== "running") return undefined;
	const holds = await holdsOf(sql, computer);
	const block = await computerMeta(sql, computer, "block");
	const times = [
		...(block ? [(JSON.parse(block) as { endsAt: number }).endsAt] : []),
		...(holds.length === 0 ? [Number((await computerMeta(sql, computer, "last_active")) ?? now) + idleMs] : []),
		...holds.map((hold) => hold.expiresAt),
	];
	return Math.min(...times);
}

/** Whether `botId` holds the running computer. */
export async function holdsComputer(sql: Sql, computer: string, botId: string): Promise<boolean> {
	if ((await computerState(sql, computer)) !== "running") return false;
	return (await holdsOf(sql, computer)).some((hold) => hold.botId === botId);
}
