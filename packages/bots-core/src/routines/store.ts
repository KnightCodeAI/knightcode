// Routines (spec section 12): a prompt on a bot plus triggers, any of which fires it, with a standing grant for what it
// may do when outside text starts it (section 24). Kept with their run history; their routing keys are indexed in
// `routine_triggers` so inbound events find them. Schedules are run by the bot's alarm; missed firings become one
// catch-up run that is told it is late. One-off reminders are schedules that fire once. A routine can end: on a date
// (no run starts after it, and it turns itself off) or when the bot reaches the outcome it runs until. Copied from the Worker's
// routines/routines.ts; its edges changed from the bot object's SQLite and D1 to `Sql` in the account's scope.
import {
	freeRoutineColor,
	isReminder,
	type Grant,
	type ModelRef,
	type Routine,
	type RoutineColor,
	type Trigger,
} from "@knightcode/bots-protocol";
import type { Sql } from "@knightcode/bots-ports";
import { nextFire } from "./schedule.ts";

let clock: () => number = () => Date.now();
/** Tests only: the routines' clock (`undefined` restores the real one). */
export function setRoutineClock(next: (() => number) | undefined): void {
	clock = next ?? (() => Date.now());
}
export const routineNow = () => clock();

export interface RoutineInput {
	name: string;
	prompt: string;
	triggers: Trigger[];
	grant: Grant;
	active?: boolean;
	/** Its calendar colour; a new routine without one takes the account's least-used colour. */
	color?: RoutineColor;
	model?: ModelRef;
	/** No run starts after this time; null clears it. */
	endsAt?: number | null;
	/** The outcome it runs until; null clears it. */
	until?: string | null;
	tellOnly?: boolean;
	/** When it comes due while the bot is busy: run beside the chat (the default) or wait behind its work. */
	whenBusy?: "alongside" | "wait";
}

export interface RoutineRun {
	id: string;
	routineId: string;
	firedAt: number;
	title: string;
	startedBy: "routine" | "email" | "webhook" | "channel";
	lateMs: number;
	/** The run failed: it ended without an answer (the model failed, the run broke), or the bot said its task failed. */
	failed?: boolean;
	/** Why, when the bot said its task could not be done. */
	failReason?: string;
	/** When the run ended; unset while it runs. */
	endedAt?: number;
	/** The owner stopped it. */
	stopped?: boolean;
}

type Row = {
	id: string;
	bot_id: string;
	name: string;
	prompt: string;
	triggers: Trigger[];
	grant_json: Grant;
	active: boolean;
	model: ModelRef | null;
	next_at: string | null;
	last_run_at: string | null;
	created_at: string;
	updated_at: string;
	made_by_bot: boolean;
	ends_at: string | null;
	until_text: string | null;
	tell_only: boolean;
	when_busy: string | null;
	ended: string | null;
	last_check: NonNullable<Routine["lastCheck"]> | null;
	color: RoutineColor | null;
};

const toRoutine = (row: Row): Routine => ({
	id: row.id,
	botId: row.bot_id,
	name: row.name,
	prompt: row.prompt,
	triggers: row.triggers,
	grant: row.grant_json,
	active: row.active,
	...(row.color ? { color: row.color } : {}),
	...(row.model ? { model: row.model } : {}),
	...(row.next_at ? { nextRunAt: Number(row.next_at) } : {}),
	...(row.last_run_at ? { lastRunAt: Number(row.last_run_at) } : {}),
	updatedAt: Number(row.updated_at),
	...(row.made_by_bot ? { madeByBot: true } : {}),
	...(row.ends_at ? { endsAt: Number(row.ends_at) } : {}),
	...(row.until_text ? { until: row.until_text } : {}),
	...(row.tell_only ? { tellOnly: true } : {}),
	...(row.when_busy === "wait" ? { whenBusy: "wait" as const } : {}),
	...(row.ended ? { ended: row.ended } : {}),
	...(row.last_check ? { lastCheck: row.last_check } : {}),
});

/** The next firing, unless it falls after the routine's end. */
export function nextRunBefore(
	triggers: Trigger[],
	after: number,
	endsAt: number | null | undefined,
): number | undefined {
	const next = nextScheduledAt(triggers, after);
	return next !== undefined && (endsAt == null || next < endsAt) ? next : undefined;
}

/** The longest stretch the calendar lays out at once, and the most runs it returns. */
export const CALENDAR_SPAN_MS = 42 * 24 * 60 * 60 * 1000;
export const CALENDAR_RUNS_MAX = 1_000;

/**
 * The runs the account's active routines have scheduled from `from` (inclusive) to `to` (exclusive), in time order: the
 * same times the scheduler fires them at, stopping at each routine's end date. Event triggers have no time, so a routine
 * with only those has none.
 */
export function routineCalendar(
	routines: readonly Routine[],
	from: number,
	to: number,
): { routineId: string; botId: string; at: number }[] {
	const runs: { routineId: string; botId: string; at: number }[] = [];
	for (const routine of routines) {
		if (!routine.active) continue;
		for (let at = from - 1; runs.length < CALENDAR_RUNS_MAX;) {
			const next = nextRunBefore(routine.triggers, at, routine.endsAt);
			if (next === undefined || next >= to) break;
			runs.push({ routineId: routine.id, botId: routine.botId, at: next });
			at = next;
		}
	}
	return runs.sort((a, b) => a.at - b.at).slice(0, CALENDAR_RUNS_MAX);
}

/** Why a routine ended once its end date passed (the app shows the date in the owner's own time zone). */
export const END_DATE_PASSED = "Its end date passed";
export const endedOn = (_endsAt: number) => END_DATE_PASSED;

const cleanUntil = (until: string | null | undefined) => until?.trim().slice(0, 500) || null;

/** The next time any schedule trigger of `triggers` fires after `after`, or undefined. */
export function nextScheduledAt(triggers: Trigger[], after: number): number | undefined {
	const times = triggers.flatMap((trigger) => {
		if (trigger.kind !== "schedule") return [];
		if (trigger.cron) {
			const next = nextFire(trigger.cron, trigger.timeZone, after);
			return next === undefined ? [] : [next];
		}
		return trigger.at !== undefined && trigger.at > after ? [trigger.at] : [];
	});
	return times.length ? Math.min(...times) : undefined;
}

/** A save from a copy older than the stored routine; `current` is what is stored now. */
export class RoutineConflict extends Error {
	readonly current: Routine;
	constructor(current: Routine) {
		super("This routine was changed since it was read.");
		this.current = current;
	}
}

/** One bot's routines, in the account's scope. */
export class RoutineStore {
	readonly #sql: Sql;
	readonly #accountId: string;
	readonly #botId: string;

	constructor(sql: Sql, accountId: string, botId: string) {
		this.#sql = sql;
		this.#accountId = accountId;
		this.#botId = botId;
	}

	async get(id: string): Promise<Routine | undefined> {
		const { rows } = await this.#sql.query<Row>("SELECT * FROM routines WHERE id = $1 AND bot_id = $2", [
			id,
			this.#botId,
		]);
		return rows[0] && toRoutine(rows[0]);
	}

	async list(): Promise<Routine[]> {
		const { rows } = await this.#sql.query<Row>("SELECT * FROM routines WHERE bot_id = $1 ORDER BY created_at", [
			this.#botId,
		]);
		return rows.map(toRoutine);
	}

	async create(input: RoutineInput, options: { madeByBot?: boolean } = {}): Promise<Routine> {
		const id = `rt_${crypto.randomUUID()}`;
		const now = routineNow();
		// Each routine its own colour while the palette lasts: the least-used one across the account's routines.
		const color =
			input.color ??
			freeRoutineColor(
				(
					await this.#sql.query<{ color: string | null }>("SELECT color FROM routines WHERE account_id = $1", [
						this.#accountId,
					])
				).rows.map((row) => row.color ?? undefined),
			);
		await this.#sql.query(
			"INSERT INTO routines (id, account_id, bot_id, name, prompt, triggers, grant_json, active, model, next_at, created_at, updated_at, made_by_bot, ends_at, until_text, tell_only, when_busy, color) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11, $12, $13, $14, $15, $16, $17)",
			[
				id,
				this.#accountId,
				this.#botId,
				input.name.trim().slice(0, 120) || "Routine",
				input.prompt.slice(0, 20_000),
				JSON.stringify(input.triggers),
				JSON.stringify(input.grant),
				input.active !== false,
				input.model ? JSON.stringify(input.model) : null,
				nextRunBefore(input.triggers, now, input.endsAt) ?? null,
				now,
				options.madeByBot === true,
				input.endsAt ?? null,
				cleanUntil(input.until),
				input.tellOnly === true,
				input.whenBusy === "wait" ? "wait" : null,
				color,
			],
		);
		return (await this.get(id))!;
	}

	/** Changes a routine; with `ifUpdatedAt`, only when nobody changed it since that copy was read (else a conflict). */
	async update(id: string, patch: Partial<RoutineInput>, ifUpdatedAt?: number): Promise<Routine> {
		// Locked: two saves of one routine apply one after the other, so the conflict check sees the first.
		const { rows } = await this.#sql.query<Row>("SELECT * FROM routines WHERE id = $1 AND bot_id = $2 FOR UPDATE", [
			id,
			this.#botId,
		]);
		if (!rows[0]) throw new Error("no such routine");
		const current = toRoutine(rows[0]);
		if (ifUpdatedAt !== undefined && current.updatedAt !== ifUpdatedAt) throw new RoutineConflict(current);
		const next = { ...current, ...patch };
		const endsAt = "endsAt" in patch ? (patch.endsAt ?? null) : (current.endsAt ?? null);
		const until = "until" in patch ? cleanUntil(patch.until) : (current.until ?? null);
		// Turned on again, or given a later end: it is no longer ended.
		const ended =
			patch.active === true || ("endsAt" in patch && (endsAt === null || endsAt > routineNow()))
				? null
				: (current.ended ?? null);
		await this.#sql.query(
			"UPDATE routines SET name = $1, prompt = $2, triggers = $3, grant_json = $4, active = $5, model = $6, next_at = $7, updated_at = $8, ends_at = $10, until_text = $11, tell_only = $12, ended = $13, when_busy = $14, color = $15 WHERE id = $9",
			[
				next.name,
				next.prompt,
				JSON.stringify(next.triggers),
				JSON.stringify(next.grant),
				next.active,
				next.model ? JSON.stringify(next.model) : null,
				nextRunBefore(next.triggers, routineNow(), endsAt) ?? null,
				// Strictly later than the copy it replaces, even within one millisecond.
				Math.max(routineNow(), (current.updatedAt ?? 0) + 1),
				id,
				endsAt,
				until,
				next.tellOnly === true,
				ended,
				next.whenBusy === "wait" ? "wait" : null,
				next.color ?? null,
			],
		);
		return (await this.get(id))!;
	}

	/** Ends a routine: turned off, with why (its end date passed, or its outcome was reached). */
	async end(id: string, why: string): Promise<Routine | undefined> {
		await this.#sql.query(
			"UPDATE routines SET active = false, next_at = NULL, ended = $1, updated_at = $2 WHERE id = $3 AND bot_id = $4",
			[why.slice(0, 300), routineNow(), id, this.#botId],
		);
		return this.get(id);
	}

	/** Saves what a run checked, for the next run to compare with. */
	async recordCheck(id: string, check: NonNullable<Routine["lastCheck"]>): Promise<void> {
		await this.#sql.query("UPDATE routines SET last_check = $1 WHERE id = $2 AND bot_id = $3", [
			JSON.stringify(check),
			id,
			this.#botId,
		]);
	}

	/** Deletes a routine with its runs, retry and routing rows (they refer to it). */
	async delete(id: string): Promise<void> {
		await this.#sql.query("DELETE FROM routines WHERE id = $1 AND bot_id = $2", [id, this.#botId]);
	}

	/** Whether `routineId` started fewer than `perMinute` runs in the minute before `now`. */
	async underRate(routineId: string, now: number, perMinute: number): Promise<boolean> {
		const { rows } = await this.#sql.query<{ n: string }>(
			"SELECT COUNT(*) AS n FROM routine_runs WHERE routine_id = $1 AND fired_at > $2",
			[routineId, now - 60_000],
		);
		return Number(rows[0]!.n) < perMinute;
	}

	/**
	 * Records a firing and moves the schedule past `now`: every missed firing is covered by this one run. A reminder
	 * turns itself off after its run.
	 */
	async recordRun(
		routine: Routine,
		run: Omit<RoutineRun, "id" | "routineId"> & { delivery?: string | undefined },
	): Promise<RoutineRun> {
		const id = `run_${crypto.randomUUID()}`;
		await this.#sql.query(
			"INSERT INTO routine_runs (id, account_id, bot_id, routine_id, fired_at, title, started_by, late_ms, delivery) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
			[
				id,
				this.#accountId,
				this.#botId,
				routine.id,
				run.firedAt,
				run.title.slice(0, 200),
				run.startedBy,
				run.lateMs,
				run.delivery ?? null,
			],
		);
		const next = nextRunBefore(routine.triggers, routineNow(), routine.endsAt);
		// A schedule with no firing left before its end date ends with this run; a routine with other triggers stays on,
		// and its end date stops it when an event comes after it.
		const lastBeforeEnd =
			routine.endsAt !== undefined &&
			next === undefined &&
			routine.triggers.every((trigger) => trigger.kind === "schedule");
		await this.#sql.query("UPDATE routines SET last_run_at = $1, next_at = $2, active = $3, ended = $4 WHERE id = $5", [
			run.firedAt,
			next ?? null,
			(isReminder(routine.triggers) && run.startedBy === "routine") || lastBeforeEnd ? false : routine.active,
			lastBeforeEnd ? endedOn(routine.endsAt!) : (routine.ended ?? null),
			routine.id,
		]);
		const { delivery: _named, ...recorded } = run;
		return { id, routineId: routine.id, ...recorded };
	}

	/** Whether this routine already ran for the delivery its sender named (a retry of it runs nothing). */
	async ranDelivery(routineId: string, delivery: string): Promise<boolean> {
		const { rows } = await this.#sql.query("SELECT 1 FROM routine_runs WHERE routine_id = $1 AND delivery = $2", [
			routineId,
			delivery,
		]);
		return rows.length > 0;
	}

	/** Marks the routine's newest run as failed, with the reason the bot gave when it said its task failed. */
	async markFailed(routineId: string, reason?: string): Promise<void> {
		await this.#sql.query(
			"UPDATE routine_runs SET failed = true, fail_reason = COALESCE($2, fail_reason) WHERE id = (SELECT id FROM routine_runs WHERE routine_id = $1 ORDER BY fired_at DESC LIMIT 1)",
			[routineId, reason ?? null],
		);
	}

	/** Marks the routine's newest unfinished run as ended now, stopped by the owner or not. */
	async markEnded(routineId: string, stopped: boolean, at = Date.now()): Promise<void> {
		await this.#sql.query(
			"UPDATE routine_runs SET ended_at = $1, stopped = $2 WHERE id = (SELECT id FROM routine_runs WHERE routine_id = $3 AND ended_at IS NULL ORDER BY fired_at DESC LIMIT 1)",
			[at, stopped, routineId],
		);
	}

	/**
	 * Ends every run still open: called once the bot has gone idle, when none can still be going. A run whose event came
	 * while another was running (the bot tracks one routine input at a time) would otherwise stay open for ever.
	 */
	async closeOpen(at = Date.now()): Promise<void> {
		await this.#sql.query(
			"UPDATE routine_runs SET ended_at = $1 WHERE bot_id = $2 AND ended_at IS NULL AND fired_at <= $1",
			[at, this.#botId],
		);
	}

	async runs(routineId: string): Promise<RoutineRun[]> {
		const { rows } = await this.#sql.query<{
			id: string;
			routine_id: string;
			fired_at: string;
			title: string;
			started_by: RoutineRun["startedBy"];
			late_ms: string;
			failed: boolean;
			fail_reason: string | null;
			ended_at: string | null;
			stopped: boolean;
		}>("SELECT * FROM routine_runs WHERE routine_id = $1 AND bot_id = $2 ORDER BY fired_at DESC", [
			routineId,
			this.#botId,
		]);
		return rows.map((row) => ({
			id: row.id,
			routineId: row.routine_id,
			firedAt: Number(row.fired_at),
			title: row.title,
			startedBy: row.started_by,
			lateMs: Number(row.late_ms),
			...(row.failed ? { failed: true } : {}),
			...(row.fail_reason ? { failReason: row.fail_reason } : {}),
			...(row.ended_at !== null ? { endedAt: Number(row.ended_at) } : {}),
			...(row.stopped ? { stopped: true } : {}),
		}));
	}
}

/** How long a routine waits behind the run under way before it is handed to that run. */
export const HANDOVER_MS = 5 * 60_000;
/** The bot_meta keys of a routine waiting to be handed over: when, and which input. */
export const HANDOVER_AT = "routine_handover_at";
export const HANDOVER = "routine_handover";

/**
 * The bot's earliest due time: an active routine's schedule, a retry, or a waiting routine's handover. Runs in the
 * account's scope.
 */
export async function routineDeadline(sql: Sql, botId: string): Promise<number | undefined> {
	const { rows } = await sql.query<{ at: string | null }>(
		`SELECT LEAST((SELECT MIN(next_at) FROM routines WHERE bot_id = $1 AND active AND next_at IS NOT NULL), (SELECT MIN(due_at) FROM routine_retries WHERE bot_id = $1 AND due_at IS NOT NULL), (SELECT NULLIF(value, '')::bigint FROM bot_meta WHERE bot_id = $1 AND key = '${HANDOVER_AT}')) AS at`,
		[botId],
	);
	return rows[0]?.at ? Number(rows[0].at) : undefined;
}
