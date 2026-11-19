// Routines (spec section 12): a prompt on a bot plus triggers, any of which fires it, with a standing grant for what it
// may do when outside text starts it (section 24). Stored in the bot object with their run history; their routing keys
// are indexed in D1 so inbound events find them. Schedules are run by the bot's alarm; missed firings become one
// catch-up run that is told it is late. One-off reminders are schedules that fire once.
import type { Grant, ModelRef, Routine, Trigger } from "@knightcode/bots-protocol";
import { type HostWrite, immediateWrite } from "../bot/host-sql.ts";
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
	/** When the run ended; unset while it runs (and for runs recorded before this was kept). */
	endedAt?: number;
	/** The owner stopped it. */
	stopped?: boolean;
}

type Row = {
	id: string;
	name: string;
	prompt: string;
	triggers: string;
	grant_json: string;
	active: number;
	model: string | null;
	next_at: number | null;
	last_run_at: number | null;
	created_at: number;
	updated_at: number | null;
	made_by_bot: number;
};

const toRoutine = (botId: string, row: Row): Routine => ({
	id: row.id,
	botId,
	name: row.name,
	prompt: row.prompt,
	triggers: JSON.parse(row.triggers) as Trigger[],
	grant: JSON.parse(row.grant_json) as Grant,
	active: row.active === 1,
	...(row.model ? { model: JSON.parse(row.model) as ModelRef } : {}),
	...(row.next_at ? { nextRunAt: row.next_at } : {}),
	...(row.last_run_at ? { lastRunAt: row.last_run_at } : {}),
	updatedAt: row.updated_at ?? row.created_at,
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

import { isReminder } from "@knightcode/bots-protocol";

export { isReminder };

export class RoutineStore {
	readonly #sql: SqlStorage;
	readonly #write: HostWrite;
	readonly #botId: string;

	constructor(sql: SqlStorage, botId: string, write: HostWrite = immediateWrite(sql)) {
		this.#sql = sql;
		this.#write = write;
		this.#botId = botId;
		sql.exec(`CREATE TABLE IF NOT EXISTS routines (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			prompt TEXT NOT NULL,
			triggers TEXT NOT NULL,
			grant_json TEXT NOT NULL,
			active INTEGER NOT NULL,
			model TEXT,
			next_at INTEGER,
			last_run_at INTEGER,
			created_at INTEGER NOT NULL
		)`);
		sql.exec(`CREATE TABLE IF NOT EXISTS routine_runs (
			id TEXT PRIMARY KEY,
			routine_id TEXT NOT NULL,
			fired_at INTEGER NOT NULL,
			title TEXT NOT NULL,
			started_by TEXT NOT NULL,
			late_ms INTEGER NOT NULL
		)`);
		// Added later: whether the run failed.
		const runColumns = new Set(sql.exec<{ name: string }>("PRAGMA table_info(routine_runs)").toArray().map((column) => column.name));
		if (!runColumns.has("failed")) sql.exec("ALTER TABLE routine_runs ADD COLUMN failed INTEGER NOT NULL DEFAULT 0");
		// Added later: when the run ended, and whether the owner stopped it (a run's length is not "until now").
		if (!runColumns.has("ended_at")) sql.exec("ALTER TABLE routine_runs ADD COLUMN ended_at INTEGER");
		if (!runColumns.has("stopped")) sql.exec("ALTER TABLE routine_runs ADD COLUMN stopped INTEGER NOT NULL DEFAULT 0");
		// Added later: when it last changed (a save from an older copy is refused), and whether the bot made it itself.
		const columns = new Set(sql.exec<{ name: string }>("PRAGMA table_info(routines)").toArray().map((column) => column.name));
		if (!columns.has("updated_at")) sql.exec("ALTER TABLE routines ADD COLUMN updated_at INTEGER");
		if (!columns.has("made_by_bot")) sql.exec("ALTER TABLE routines ADD COLUMN made_by_bot INTEGER NOT NULL DEFAULT 0");
	}

	get(id: string): Routine | undefined {
		const row = this.#sql.exec<Row>("SELECT * FROM routines WHERE id = ?", id).toArray()[0];
		return row ? toRoutine(this.#botId, row) : undefined;
	}

	list(): Routine[] {
		return this.#sql.exec<Row>("SELECT * FROM routines ORDER BY created_at").toArray().map((row) => toRoutine(this.#botId, row));
	}

	async create(input: RoutineInput, options: { madeByBot?: boolean } = {}): Promise<Routine> {
		const id = `rt_${crypto.randomUUID()}`;
		const nextAt = nextScheduledAt(input.triggers, routineNow()) ?? null;
		await this.#write((sql) =>
			sql.exec(
				"INSERT INTO routines (id, name, prompt, triggers, grant_json, active, model, next_at, created_at, updated_at, made_by_bot) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				id,
				input.name.trim().slice(0, 120) || "Routine",
				input.prompt.slice(0, 20_000),
				JSON.stringify(input.triggers),
				JSON.stringify(input.grant),
				input.active === false ? 0 : 1,
				input.model ? JSON.stringify(input.model) : null,
				nextAt,
				routineNow(),
				routineNow(),
				options.madeByBot ? 1 : 0,
			),
		);
		return this.get(id)!;
	}

	/** Changes a routine; with `ifUpdatedAt`, only when nobody changed it since that copy was read (else `conflict`). */
	async update(id: string, patch: Partial<RoutineInput>, ifUpdatedAt?: number): Promise<Routine> {
		const current = this.get(id);
		if (!current) throw new Error("no such routine");
		if (ifUpdatedAt !== undefined && current.updatedAt !== ifUpdatedAt) throw new RoutineConflict(current);
		const next = { ...current, ...patch };
		await this.#write((sql) =>
			sql.exec(
				"UPDATE routines SET name = ?, prompt = ?, triggers = ?, grant_json = ?, active = ?, model = ?, next_at = ?, updated_at = ? WHERE id = ?",
				next.name,
				next.prompt,
				JSON.stringify(next.triggers),
				JSON.stringify(next.grant),
				next.active ? 1 : 0,
				next.model ? JSON.stringify(next.model) : null,
				nextScheduledAt(next.triggers, routineNow()) ?? null,
				// Strictly later than the copy it replaces, even within one millisecond.
				Math.max(routineNow(), (current.updatedAt ?? 0) + 1),
				id,
			),
		);
		return this.get(id)!;
	}

	delete(id: string): Promise<void> {
		return this.#write((sql) => {
			sql.exec("DELETE FROM routines WHERE id = ?", id);
			sql.exec("DELETE FROM routine_runs WHERE routine_id = ?", id);
		});
	}

	/** The earliest schedule deadline of an active routine, for the bot's alarm. */
	nextDeadline(): number | undefined {
		const row = this.#sql.exec<{ at: number | null }>("SELECT MIN(next_at) AS at FROM routines WHERE active = 1 AND next_at IS NOT NULL").one();
		return row.at ?? undefined;
	}

	/** Active routines whose schedule is due. */
	due(now: number): Routine[] {
		return this.#sql
			.exec<Row>("SELECT * FROM routines WHERE active = 1 AND next_at IS NOT NULL AND next_at <= ? ORDER BY next_at", now)
			.toArray()
			.map((row) => toRoutine(this.#botId, row));
	}

	/**
	 * Records a firing and moves the schedule past `now`: every missed firing is covered by this one run. A reminder
	 * turns itself off after its run.
	 */
	/** Whether `routineId` started fewer than `perMinute` runs in the minute before `now`. */
	underRate(routineId: string, now: number, perMinute: number): boolean {
		return (
			this.#sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM routine_runs WHERE routine_id = ? AND fired_at > ?", routineId, now - 60_000).one().n <
			perMinute
		);
	}

	async recordRun(routine: Routine, run: Omit<RoutineRun, "id" | "routineId">): Promise<RoutineRun> {
		const id = `run_${crypto.randomUUID()}`;
		const now = routineNow();
		await this.#write((sql) => {
			sql.exec(
				"INSERT INTO routine_runs (id, routine_id, fired_at, title, started_by, late_ms) VALUES (?, ?, ?, ?, ?, ?)",
				id,
				routine.id,
				run.firedAt,
				run.title.slice(0, 200),
				run.startedBy,
				run.lateMs,
			);
			sql.exec(
				"UPDATE routines SET last_run_at = ?, next_at = ?, active = ? WHERE id = ?",
				run.firedAt,
				nextScheduledAt(routine.triggers, now) ?? null,
				isReminder(routine.triggers) && run.startedBy === "routine" ? 0 : routine.active ? 1 : 0,
				routine.id,
			);
		});
		return { id, routineId: routine.id, ...run };
	}

	/** Marks the routine's newest run as failed. */
	markFailed(routineId: string): Promise<void> {
		return this.#write(
			(sql) => void sql.exec("UPDATE routine_runs SET failed = 1 WHERE id = (SELECT id FROM routine_runs WHERE routine_id = ? ORDER BY fired_at DESC LIMIT 1)", routineId),
		);
	}

	/** Marks the routine's newest unfinished run as ended now, stopped by the owner or not. */
	markEnded(routineId: string, stopped: boolean, at = Date.now()): Promise<void> {
		return this.#write(
			(sql) =>
				void sql.exec(
					"UPDATE routine_runs SET ended_at = ?, stopped = ? WHERE id = (SELECT id FROM routine_runs WHERE routine_id = ? AND ended_at IS NULL ORDER BY fired_at DESC LIMIT 1)",
					at,
					stopped ? 1 : 0,
					routineId,
				),
		);
	}

	/**
	 * Ends every run still open: called once the bot has gone idle, when none can still be going. A run whose event came
	 * while another was running (the bot tracks one routine input at a time) would otherwise stay open for ever.
	 */
	closeOpen(at = Date.now()): Promise<void> {
		return this.#write((sql) => void sql.exec("UPDATE routine_runs SET ended_at = ? WHERE ended_at IS NULL AND fired_at <= ?", at, at));
	}

	runs(routineId: string): RoutineRun[] {
		return this.#sql
			.exec<{ id: string; routine_id: string; fired_at: number; title: string; started_by: RoutineRun["startedBy"]; late_ms: number; failed: number; ended_at: number | null; stopped: number }>(
				"SELECT * FROM routine_runs WHERE routine_id = ? ORDER BY fired_at DESC",
				routineId,
			)
			.toArray()
			.map((row) => ({
				id: row.id,
				routineId: row.routine_id,
				firedAt: row.fired_at,
				title: row.title,
				startedBy: row.started_by,
				lateMs: row.late_ms,
				...(row.failed ? { failed: true } : {}),
				...(row.ended_at !== null ? { endedAt: row.ended_at } : {}),
				...(row.stopped ? { stopped: true } : {}),
			}));
	}
}

/** The D1 routing keys of a routine's event triggers (schedules and watches are the bot's own alarm). */
export async function routeKeys(
	db: D1Database,
	routine: Routine,
	accountId: string,
	botId: string,
): Promise<{ kind: Trigger["kind"]; key: string }[]> {
	const keys: { kind: Trigger["kind"]; key: string }[] = [];
	for (const trigger of routine.triggers) {
		if (trigger.kind === "github") keys.push({ kind: "github", key: trigger.repo.toLowerCase() });
		// Mail reaches a bot at any of its addresses (an old one keeps delivering): email routines listen on the bot.
		else if (trigger.kind === "email") keys.push({ kind: "email", key: botId });
		// An app event listens for one event of one app; with no event chosen it cannot fire, so it has no key.
		else if (trigger.kind === "composio" && trigger.event)
			keys.push({ kind: "composio", key: `${accountId}:${trigger.appId.toLowerCase()}:${trigger.event.toUpperCase()}` });
		else if (trigger.kind === "slack") {
			const teams = await db.prepare("SELECT team_id FROM slack_teams WHERE account_id = ?").bind(accountId).all<{ team_id: string }>();
			for (const team of teams.results) keys.push({ kind: "slack", key: team.team_id });
		}
	}
	return keys;
}

/**
 * Replaces a routine's routing rows (webhooks keep theirs: they hold the minted secret). True when an app-event row
 * was removed or written, so the account's registrations with Composio need a look.
 */
export async function indexRoutine(
	db: D1Database,
	input: { routine: Routine; botId: string; accountId: string },
): Promise<boolean> {
	const keys = input.routine.active ? await routeKeys(db, input.routine, input.accountId, input.botId) : [];
	const [removed] = await db.batch<{ kind: string }>([
		db.prepare("DELETE FROM routine_triggers WHERE routine_id = ? AND kind != 'webhook' RETURNING kind").bind(input.routine.id),
		...keys.map((key) =>
			db
				.prepare("INSERT OR IGNORE INTO routine_triggers (routine_id, bot_id, account_id, kind, route_key) VALUES (?, ?, ?, ?, ?)")
				.bind(input.routine.id, input.botId, input.accountId, key.kind, key.key),
		),
	]);
	return keys.some((key) => key.kind === "composio") || (removed?.results ?? []).some((row) => row.kind === "composio");
}
