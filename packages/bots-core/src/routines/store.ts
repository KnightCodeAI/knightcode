// Routines (spec section 12): a prompt on a bot plus triggers, any of which fires it, with a standing grant for what it
// may do when outside text starts it (section 24). Kept with their run history; their routing keys are indexed in
// `routine_triggers` so inbound events find them. Schedules are run by the bot's alarm; missed firings become one
// catch-up run that is told it is late. One-off reminders are schedules that fire once. Copied from the Worker's
// routines/routines.ts; its edges changed from the bot object's SQLite and D1 to `Sql` in the account's scope.
import { isReminder, type Grant, type ModelRef, type Routine, type Trigger } from "@knightcode/bots-protocol";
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
	model?: ModelRef;
}

export interface RoutineRun {
	id: string;
	routineId: string;
	firedAt: number;
	title: string;
	startedBy: "routine" | "email" | "webhook" | "channel";
	lateMs: number;
	/** The run ended without an answer (the model failed, or the run broke). */
	failed?: boolean;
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
};

const toRoutine = (row: Row): Routine => ({
	id: row.id,
	botId: row.bot_id,
	name: row.name,
	prompt: row.prompt,
	triggers: row.triggers,
	grant: row.grant_json,
	active: row.active,
	...(row.model ? { model: row.model } : {}),
	...(row.next_at ? { nextRunAt: Number(row.next_at) } : {}),
	...(row.last_run_at ? { lastRunAt: Number(row.last_run_at) } : {}),
	updatedAt: Number(row.updated_at),
	...(row.made_by_bot ? { madeByBot: true } : {}),
});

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
		await this.#sql.query(
			"INSERT INTO routines (id, account_id, bot_id, name, prompt, triggers, grant_json, active, model, next_at, created_at, updated_at, made_by_bot) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11, $12)",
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
				nextScheduledAt(input.triggers, now) ?? null,
				now,
				options.madeByBot === true,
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
		await this.#sql.query(
			"UPDATE routines SET name = $1, prompt = $2, triggers = $3, grant_json = $4, active = $5, model = $6, next_at = $7, updated_at = $8 WHERE id = $9",
			[
				next.name,
				next.prompt,
				JSON.stringify(next.triggers),
				JSON.stringify(next.grant),
				next.active,
				next.model ? JSON.stringify(next.model) : null,
				nextScheduledAt(next.triggers, routineNow()) ?? null,
				// Strictly later than the copy it replaces, even within one millisecond.
				Math.max(routineNow(), (current.updatedAt ?? 0) + 1),
				id,
			],
		);
		return (await this.get(id))!;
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
	async recordRun(routine: Routine, run: Omit<RoutineRun, "id" | "routineId">): Promise<RoutineRun> {
		const id = `run_${crypto.randomUUID()}`;
		await this.#sql.query(
			"INSERT INTO routine_runs (id, account_id, bot_id, routine_id, fired_at, title, started_by, late_ms) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
			[id, this.#accountId, this.#botId, routine.id, run.firedAt, run.title.slice(0, 200), run.startedBy, run.lateMs],
		);
		await this.#sql.query("UPDATE routines SET last_run_at = $1, next_at = $2, active = $3 WHERE id = $4", [
			run.firedAt,
			nextScheduledAt(routine.triggers, routineNow()) ?? null,
			isReminder(routine.triggers) && run.startedBy === "routine" ? false : routine.active,
			routine.id,
		]);
		return { id, routineId: routine.id, ...run };
	}

	/** Marks the routine's newest run as failed. */
	async markFailed(routineId: string): Promise<void> {
		await this.#sql.query(
			"UPDATE routine_runs SET failed = true WHERE id = (SELECT id FROM routine_runs WHERE routine_id = $1 ORDER BY fired_at DESC LIMIT 1)",
			[routineId],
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
			...(row.ended_at !== null ? { endedAt: Number(row.ended_at) } : {}),
			...(row.stopped ? { stopped: true } : {}),
		}));
	}
}

/** The bot's earliest due time: an active routine's schedule or a retry. Runs in the account's scope. */
export async function routineDeadline(sql: Sql, botId: string): Promise<number | undefined> {
	const { rows } = await sql.query<{ at: string | null }>(
		"SELECT LEAST((SELECT MIN(next_at) FROM routines WHERE bot_id = $1 AND active AND next_at IS NOT NULL), (SELECT MIN(due_at) FROM routine_retries WHERE bot_id = $1 AND due_at IS NOT NULL)) AS at",
		[botId],
	);
	return rows[0]?.at ? Number(rows[0].at) : undefined;
}
