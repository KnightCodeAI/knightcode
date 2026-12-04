// A bot's routines on Node (spec sections 12 and 24): firing one (committed as the bot's input with the routine's
// grant, then woken where this process is), events routed to the routines they reach, schedules and retries fired by
// the bot's alarm job, and a run's outcome when the bot's work ends (done, or failed and tried again, or paused after
// three failures). The alarm is one job per bot, `bot-alarm:<id>` (runtime rule 5): the holder stores the harness's
// wake in `bot_meta`, so any process can arm it again from the database when a routine changes. Copied from the
// Worker's BotObject (#fireRoutine, routineEvent, #fireDue, #routineOutcome, #admitted, #runGrant, #arm) and
// routines/triggers.ts (dispatchEvent); their edges changed from the object to Postgres and the runner.
import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import { clearOutside } from "@knightcode/bots-core/approvals";
import { accountAllows, reachedCap } from "@knightcode/bots-core/billing";
import { noteCap } from "./caps.ts";
import { isPaused, meta, setMeta } from "@knightcode/bots-core/bots";
import {
	endedOn,
	HANDOVER,
	HANDOVER_AT,
	HANDOVER_MS,
	indexRoutine,
	nextRunBefore,
	outsideSourceOf,
	ROUTINE_MAX_FAILURES,
	ROUTINE_RETRY_MS,
	routineDeadline,
	routineInput,
	routineMatches,
	routineNow,
	type RoutineRunSpec,
	RoutineStore,
	routesFor,
	startedByOf,
	takeEvent,
	takeRunVerdict,
	type TriggerEvent,
	withoutBodyValues,
	TRIGGERS_PER_MINUTE,
} from "@knightcode/bots-core/routines";
import { Inbox } from "@knightcode/bots-core/inbox";
import { liveCodingRuns, RUN_LIMIT_MS } from "@knightcode/bots-core/runs";
import { addHostEntry, routineRunShown, withoutRoomNotes } from "@knightcode/bots-core/threads";
import type { Grant, Routine } from "@knightcode/bots-protocol";
import type { Database, Sql } from "@knightcode/bots-ports";
import { type Harness, LiveDoc, type Wake } from "@knightcode/durable";
import { appendAccountEvent } from "@knightcode/bots-db";
import type pg from "pg";
import type { JobAdder } from "../providers/jobs/graphile/index.ts";
import { armBotAlarm } from "../runs/alarm.ts";
import type { BotRunner, RunningBot } from "../runs/runner.ts";
import { type BotInput, queueInput, wakeBot } from "../runs/wake.ts";
import { cardsChanged, markFromOthers, OTHERS_KEY, RUN_KEY } from "./actions.ts";
import { alongsideRunning, laneBusy, queueAlongside } from "./alongside.ts";
import { COMPUTER_ALLOWED_KEY } from "./bot-computer.ts";
import { needsYouChanged, notifyOwner, type PushKeys } from "./inbox.ts";

const context = BACKGROUND_CONTEXT;

/** What firing routines needs: the database, the runner that takes the inputs, and the alarm jobs. */
export interface BotRoutinesConfig {
	pool: pg.Pool;
	database: Database;
	runner(): BotRunner;
	jobs: Pick<JobAdder, "add" | "remove">;
	/** An account's app events were added or removed: the provider's registrations follow. */
	appEventsChanged?(accountId: string): Promise<void>;
	/** Web Push: a routine paused after its failures pushes to the owner's devices. */
	push?: PushKeys;
}

/** The routine a bot's newest routine input belongs to, with its submission once admitted. */
type PendingRoutine = { requestId: string; submission?: string; routineId: string; run: RoutineRunSpec };

/**
 * Starts a routine's run: its prompt, the event as outside text, its grant for the run. False when nothing started (the
 * plan, a paused bot, the end date, the rate, or a delivery that already ran).
 */
export async function fireRoutine(
	config: BotRoutinesConfig,
	accountId: string,
	routine: Routine,
	run: RoutineRunSpec,
	attempt = 0,
): Promise<boolean> {
	if (!(await config.database.account(accountId, (sql) => fireIn(sql, accountId, routine, run, attempt)))) return false;
	await wakeBot(config.pool, config.runner(), accountId, routine.botId);
	// A routine queued behind work under way has a handover due: the alarm covers it.
	await rearmBot(config, accountId, routine.botId);
	// The run moved its schedule and joined its history: the owner's open routines, calendar and history follow.
	await routinesChanged(config.pool, accountId, routine.botId);
	return true;
}

/**
 * One firing inside the caller's transaction: the bot's input, its outside mark and owner's request, and the run that
 * moves the schedule past now commit together, so a firing is never recorded without its input or the other way
 * round. Wake the bot after the commit. False when the account's plan stops routines, or the routine ran too often in
 * the last minute.
 */
async function fireIn(
	sql: Sql,
	accountId: string,
	routine: Routine,
	run: RoutineRunSpec,
	attempt: number,
): Promise<boolean> {
	const botId = routine.botId;
	// A lapsed plan stops routines (sign-in, history and export still work).
	if (!(await accountAllows(sql, accountId, "routines"))) return false;
	// A paused bot runs no routine: a scheduled firing is let go (its schedule moves past now), an event is dropped.
	if (await isPaused(sql, accountId, botId)) {
		await sql.query("UPDATE routines SET next_at = $1 WHERE id = $2", [
			nextRunBefore(routine.triggers, routineNow(), routine.endsAt) ?? null,
			routine.id,
		]);
		return false;
	}
	// A reached usage cap holds a routine nobody started by hand: a scheduled firing is let go, as for a paused bot, and the
	// bot's chat says so once per cap and period (true then, so the bot is woken to show it). The owner's Test run is work
	// they wait on.
	const cap = await reachedCap(sql, accountId, botId, run.test === true);
	if (cap) {
		await sql.query("UPDATE routines SET next_at = $1 WHERE id = $2", [
			nextRunBefore(routine.triggers, routineNow(), routine.endsAt) ?? null,
			routine.id,
		]);
		return noteCap(sql, accountId, botId, cap, `Routine "${routine.name}" did not run.`);
	}
	const store = new RoutineStore(sql, accountId, botId);
	// Its end date passed: nothing more starts, and it turns itself off (an owner's Test run still runs).
	if (routine.endsAt !== undefined && routineNow() >= routine.endsAt && !run.test) {
		if (routine.active) {
			const ended = await store.end(routine.id, endedOn(routine.endsAt));
			if (ended) await indexRoutine(sql, ended, accountId);
		}
		return false;
	}
	// A delivery its sender named once already (a webhook's retry): it ran, so nothing runs or is recorded again.
	const delivery = run.event?.fields.delivery;
	if (delivery && attempt === 0 && (await store.ranDelivery(routine.id, delivery))) return false;
	if (!(await store.underRate(routine.id, routineNow(), TRIGGERS_PER_MINUTE))) return false;
	const input = await routineInput(routine, run, attempt);
	// A run that starts while the bot is idle starts clean; an event's run carries the outside mark. A routine running
	// beside the chat keeps the marks too: they are cleared only while neither lane works.
	const busy = (await meta(sql, botId, "status")) === "working";
	if (!(await laneBusy(sql, botId))) await clearOutside(sql, botId, [RUN_KEY, OTHERS_KEY, COMPUTER_ALLOWED_KEY]);
	// Due while the chat works: it runs on time beside the chat, unless the owner asked it to wait or one already does.
	if (busy && routine.whenBusy !== "wait" && !(await alongsideRunning(sql, botId))) {
		if (run.event) await markFromOthers(sql, accountId, botId, outsideSourceOf(run.event));
		await queueAlongside(sql, accountId, botId, {
			requestId: input.requestId,
			routineId: routine.id,
			name: routine.name,
			prompt: input.content,
			grant: routine.tellOnly ? ({ ...routine.grant, tellOnly: true } as Grant) : routine.grant,
			shown: routineRunShown(withoutRoomNotes(input.content), input.entry.data),
		});
		await store.recordRun(routine, { ...run, delivery: attempt === 0 ? delivery : undefined });
		return true;
	}
	// Queued behind the run under way: if that run is still going in HANDOVER_MS, this routine is handed to it.
	if (busy) {
		await setMeta(sql, accountId, botId, HANDOVER_AT, String(routineNow() + HANDOVER_MS));
		await setMeta(sql, accountId, botId, HANDOVER, JSON.stringify({ requestId: input.requestId, name: routine.name }));
	}
	if (run.event) await markFromOthers(sql, accountId, botId, outsideSourceOf(run.event));
	await setMeta(sql, accountId, botId, "owner_request", input.ownerRequest);
	// Which input is this routine's, so its outcome (done, or failed and retried) is known when the work ends.
	await setMeta(
		sql,
		accountId,
		botId,
		"routine_input",
		JSON.stringify({ requestId: input.requestId, routineId: routine.id, run } satisfies PendingRoutine),
	);
	await queueInput(sql, accountId, botId, {
		requestId: input.requestId,
		content: input.content,
		// Its own entry: the chat shows the run as a row, not as the owner's message.
		entry: input.entry,
		whenBusy: "followUp",
		// A routine that only reports carries that with its grant: every action in its run asks.
		grant: routine.tellOnly ? ({ ...routine.grant, tellOnly: true } as Grant) : routine.grant,
	});
	await store.recordRun(routine, { ...run, delivery: attempt === 0 ? delivery : undefined });
	return true;
}

/**
 * Hands an event to each routine its key reaches; a routine whose trigger takes it fires, at most once. `perAccount`
 * adds what only the account knows (its own Slack user, for "only my reactions"). How many fired.
 */
export async function dispatchEvent(
	config: BotRoutinesConfig,
	event: TriggerEvent,
	perAccount?: (accountId: string) => Promise<Record<string, string | undefined>>,
): Promise<number> {
	const routes = await config.database.system(`routines: route ${event.kind}`, (sql) =>
		routesFor(sql, event.kind, event.routeKey),
	);
	let fired = 0;
	for (const route of routes) {
		// A repository's events reach only accounts that installed the app on the installation that sent them.
		if (
			event.kind === "github" &&
			!(await holdsInstallation(config.database, route.accountId, event.fields.installation))
		)
			continue;
		const extra = perAccount ? await perAccount(route.accountId) : {};
		if (
			await routineEvent(config, route.accountId, route.routineId, { ...event, fields: { ...event.fields, ...extra } })
		)
			fired++;
	}
	return fired;
}

/** Whether `accountId` holds the source-control installation an event came through. */
async function holdsInstallation(
	database: Database,
	accountId: string,
	installation: string | undefined,
): Promise<boolean> {
	if (!installation) return false;
	const { rows } = await database.account(accountId, (sql) =>
		sql.query("SELECT 1 FROM source_control_installations WHERE installation_id = $1", [installation]),
	);
	return rows.length > 0;
}

/** An event routed to one routine: it fires when an active trigger of the routine takes it. Whether it was taken. */
export async function routineEvent(
	config: BotRoutinesConfig,
	accountId: string,
	routineId: string,
	event: TriggerEvent,
): Promise<boolean> {
	const taken = await config.database.account(accountId, async (sql) => {
		const { rows } = await sql.query<{ bot_id: string }>("SELECT bot_id FROM routines WHERE id = $1", [routineId]);
		const routine = rows[0] ? await new RoutineStore(sql, accountId, rows[0].bot_id).get(routineId) : undefined;
		if (!routine?.active || !routineMatches(routine, event)) return undefined;
		const next = await takeEvent(sql, accountId, routine, withoutBodyValues(event));
		return { routine, event: next };
	});
	if (!taken) return false;
	// Held for the next person's message: taken, though nothing runs yet.
	if (taken.event === "held") return true;
	return fireRoutine(config, accountId, taken.routine, {
		firedAt: routineNow(),
		title: taken.event.title,
		startedBy: startedByOf(taken.event),
		lateMs: 0,
		event: taken.event,
	});
}

/**
 * Due scheduled routines and retries of one bot: one run each, however many firings were missed. Each is claimed
 * (`SKIP LOCKED`) and fired in one transaction, so two alarms at once never fire one routine twice.
 */
export async function fireDue(config: BotRoutinesConfig, accountId: string, botId: string): Promise<void> {
	const now = routineNow();
	const fired = await config.database.account(accountId, async (sql) => {
		const store = new RoutineStore(sql, accountId, botId);
		let count = 0;
		// Taken off the clock first: a retry in flight is decided by its outcome.
		const { rows: retries } = await sql.query<{ routine_id: string; failures: number; run: RoutineRunSpec }>(
			"UPDATE routine_retries SET due_at = NULL WHERE routine_id IN (SELECT routine_id FROM routine_retries WHERE bot_id = $1 AND due_at IS NOT NULL AND due_at <= $2 FOR UPDATE SKIP LOCKED) RETURNING routine_id, failures, run",
			[botId, now],
		);
		for (const retry of retries) {
			const routine = await store.get(retry.routine_id);
			if (!routine?.active) await sql.query("DELETE FROM routine_retries WHERE routine_id = $1", [retry.routine_id]);
			else if (
				await fireIn(
					sql,
					accountId,
					routine,
					{ ...retry.run, firedAt: now, title: `Retry of ${routine.name}` },
					retry.failures,
				)
			)
				count++;
		}
		// A routine that waited HANDOVER_MS behind the run under way joins it, if it is still queued.
		const handoverAt = Number((await meta(sql, botId, HANDOVER_AT)) || 0);
		if (handoverAt && handoverAt <= now) {
			const waiting = JSON.parse((await meta(sql, botId, HANDOVER)) || "null") as {
				requestId: string;
				name: string;
			} | null;
			const pending = JSON.parse((await meta(sql, botId, "routine_input")) || "null") as PendingRoutine | null;
			await setMeta(sql, accountId, botId, HANDOVER_AT, "");
			await setMeta(sql, accountId, botId, HANDOVER, "");
			if (waiting && pending?.requestId === waiting.requestId && pending.submission) {
				await queueInput(sql, accountId, botId, {
					kind: "handover",
					requestId: `handover:${waiting.requestId}`,
					submission: pending.submission,
					note: `Routine "${waiting.name}" waited ${HANDOVER_MS / 60_000} minutes behind the work under way, so it was handed to it.`,
				});
				count++;
			}
		}
		const { rows: due } = await sql.query<{ id: string }>(
			"SELECT id FROM routines WHERE bot_id = $1 AND active AND next_at IS NOT NULL AND next_at <= $2 ORDER BY next_at FOR UPDATE SKIP LOCKED",
			[botId, now],
		);
		for (const row of due) {
			const routine = (await store.get(row.id))!;
			const run = {
				firedAt: now,
				title: `Scheduled run of ${routine.name}`,
				startedBy: "routine" as const,
				lateMs: now - (routine.nextRunAt ?? now),
			};
			if (await fireIn(sql, accountId, routine, run, 0)) count++;
		}
		return count;
	});
	if (fired > 0) await wakeBot(config.pool, config.runner(), accountId, botId);
}

/**
 * The runner's hook for each admitted input: every input is recorded with the grant it carries (a routine's), so the
 * run's grant is known; a routine's input also notes its submission for the outcome.
 */
export async function routineInputAdmitted(
	database: Database,
	bot: RunningBot,
	input: BotInput,
	submissionId: string,
): Promise<void> {
	if (input.kind && input.kind !== "input") return;
	await database.account(bot.accountId, async (sql) => {
		await sql.query(
			"INSERT INTO run_inputs (request_id, account_id, bot_id, submission_id, grant_json, at) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (request_id) DO UPDATE SET submission_id = excluded.submission_id",
			[
				input.requestId,
				bot.accountId,
				bot.botId,
				submissionId,
				input.grant ? JSON.stringify(input.grant) : null,
				Date.now(),
			],
		);
		const pending = JSON.parse((await meta(sql, bot.botId, "routine_input")) || "null") as PendingRoutine | null;
		if (pending?.requestId === input.requestId)
			await setMeta(
				sql,
				bot.accountId,
				bot.botId,
				"routine_input",
				JSON.stringify({ ...pending, submission: submissionId }),
			);
	});
}

/**
 * The grant of the run going now: a routine's, when every input placed in the run is a routine's. Any other input in the
 * run (the owner's, a chat's) leaves it without a grant. Settled inputs are forgotten here.
 */
export async function runGrant(
	database: Database,
	harness: Harness,
	accountId: string,
	botId: string,
): Promise<{ grant: Grant; since: number; tellOnly?: boolean } | undefined> {
	const { rows } = await database.account(accountId, (sql) =>
		sql.query<{ request_id: string; submission_id: string | null; grant_json: Grant | null; at: string }>(
			"SELECT request_id, submission_id, grant_json, at FROM run_inputs WHERE bot_id = $1 ORDER BY at",
			[botId],
		),
	);
	const placed: typeof rows = [];
	for (const row of rows) {
		if (!row.submission_id) continue;
		const submission = await harness.submission(row.submission_id as never, context);
		const status = submission ? (await submission.status(context)).status : "done";
		if (status === "done" || status === "unanswered")
			await database.account(accountId, (sql) =>
				sql.query("DELETE FROM run_inputs WHERE request_id = $1", [row.request_id]),
			);
		else if (status === "placed") placed.push(row);
	}
	if (placed.length === 0 || placed.some((row) => row.grant_json === null)) return undefined;
	const { tellOnly, ...grant } = placed[0]!.grant_json! as Grant & { tellOnly?: boolean };
	return { grant, since: Number(placed[0]!.at), ...(tellOnly ? { tellOnly: true } : {}) };
}

/**
 * A routine's run ended: done clears its failure count; failed is tried again after a pause (1 minute, then 5), and
 * after three failures in a row the routine is turned off and the owner told. A run the owner stopped is neither.
 * Called by the holder when the bot's work ends. Returns the routine whose run ended, when one did.
 */
export async function routineOutcome(config: BotRoutinesConfig, bot: RunningBot): Promise<string | undefined> {
	const { database } = config;
	const { accountId, botId, harness } = bot;
	const pending = await database.account(
		accountId,
		async (sql) => JSON.parse((await meta(sql, botId, "routine_input")) || "null") as PendingRoutine | null,
	);
	if (!pending?.submission) return undefined;
	const submission = await harness.submission(pending.submission as never, context);
	const record = submission ? await submission.status(context) : undefined;
	if (record && record.status !== "done" && record.status !== "unanswered") return undefined;
	const root = await harness.root(context);
	const failure = (await harness.snapshot(LiveDoc, root.id, context))?.runFailure;
	const ours = failure?.inputs?.map(String).includes(pending.submission) === true;
	const failed =
		record !== undefined &&
		record.status !== "done" &&
		ours &&
		failure!.reason !== "aborted" &&
		failure!.reason !== "nothing_to_answer";
	let appEvents = false;
	// A routine paused after its failures: the owner's inbox asks them to look at it.
	let paused: { name: string; failures: number; detail: string } | undefined;
	const retryAt = await database.account(accountId, async (sql) => {
		const store = new RoutineStore(sql, accountId, botId);
		await setMeta(sql, accountId, botId, "routine_input", "");
		const clear = () => sql.query("DELETE FROM routine_retries WHERE routine_id = $1", [pending.routineId]);
		// The run is over: its history shows how long it took, and a run the owner stopped says so.
		await store.markEnded(pending.routineId, record?.status !== "done" && ours && failure?.reason === "aborted");
		// The bot is idle: runs that started while this one was going are over too.
		await store.closeOpen();
		// The bot said its task could not be done: the run shows as failed with its reason. It answered, so it is not
		// tried again, nor counted towards turning the routine off.
		const verdict = await takeRunVerdict(sql, botId, pending.requestId);
		if (!failed && verdict && "failed" in verdict) await store.markFailed(pending.routineId, verdict.failed);
		const routine = failed ? await store.get(pending.routineId) : undefined;
		if (!routine) return void (await clear());
		await store.markFailed(routine.id);
		const { rows } = await sql.query<{ failures: number }>(
			"SELECT failures FROM routine_retries WHERE routine_id = $1",
			[routine.id],
		);
		const failures = (rows[0]?.failures ?? 0) + 1;
		const why = failure!.detail ? ` (${failure!.detail.replace(/\s+/g, " ").slice(0, 160)})` : "";
		const say = (text: string) =>
			addHostEntry(sql, accountId, botId, {
				kind: "event",
				id: `event-${crypto.randomUUID()}`,
				text,
				createdAt: Date.now(),
			});
		if (failures >= ROUTINE_MAX_FAILURES) {
			await clear();
			appEvents = await indexRoutine(sql, await store.update(routine.id, { active: false }), accountId);
			await say(
				`Routine "${routine.name}" failed ${failures} times in a row${why} and is paused. Turn it on again in its settings once the cause is fixed.`,
			);
			paused = { name: routine.name, failures, detail: failure!.detail?.slice(0, 300) ?? failure!.reason };
			// The owner's inbox item commits with the pause, so nothing shows the routine paused without it.
			await new Inbox(sql, accountId).add({
				kind: "question",
				botId,
				title: `Routine "${paused.name}" is paused after ${paused.failures} failures`,
				detail: paused.detail,
			});
			return undefined;
		}
		const wait = ROUTINE_RETRY_MS[failures - 1]!;
		await sql.query(
			"INSERT INTO routine_retries (routine_id, account_id, bot_id, failures, due_at, run) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (routine_id) DO UPDATE SET failures = excluded.failures, due_at = excluded.due_at, run = excluded.run",
			[routine.id, accountId, botId, failures, routineNow() + wait, JSON.stringify(pending.run)],
		);
		await say(
			`Routine "${routine.name}" failed${why}. Trying again in ${Math.round(wait / 60_000)} ${wait === 60_000 ? "minute" : "minutes"}.`,
		);
		return routineNow() + wait;
	});
	// The run ended (or failed and waits, or paused the routine): its history and the routine's state change.
	await routinesChanged(config.pool, accountId, botId);
	if (!failed) return pending.routineId;
	await cardsChanged(config.pool, botId);
	if (paused) {
		await needsYouChanged(config, accountId, [botId]);
		await notifyOwner(
			config,
			accountId,
			botId,
			"input",
			`Routine "${paused.name}" is paused after ${paused.failures} failures.`,
		);
	}
	if (appEvents) await config.appEventsChanged?.(accountId);
	if (retryAt !== undefined) await rearmBot(config, accountId, botId);
	return pending.routineId;
}

/** The holder's wake, stored so any process can arm the bot's alarm again from the database. */
export async function storeWake(database: Database, accountId: string, botId: string, wake: Wake): Promise<void> {
	await database.account(accountId, (sql) =>
		setMeta(
			sql,
			accountId,
			botId,
			"wake",
			JSON.stringify({ active: wake.active, ...(wake.at !== undefined ? { at: wake.at } : {}) }),
		),
	);
}

/**
 * Tells the owner's open apps that a bot's routines changed, so its routine list, the calendar and run history load
 * again. Never fails the change it reports.
 */
export async function routinesChanged(pool: pg.Pool, accountId: string, botId: string): Promise<void> {
	await appendAccountEvent(pool, accountId, { kind: "routines", botId }).catch((error: unknown) =>
		console.error(`bot ${botId}: routines event`, error),
	);
}

/**
 * Arms the bot's alarm job from what is stored: the harness's last wake, the routines' deadlines, and when a live coding
 * run reaches its two hours.
 */
export async function rearmBot(
	config: Pick<BotRoutinesConfig, "database" | "jobs">,
	accountId: string,
	botId: string,
): Promise<void> {
	const { wake, deadlines } = await config.database.account(accountId, async (sql) => {
		const routine = await routineDeadline(sql, botId);
		return {
			wake: JSON.parse((await meta(sql, botId, "wake")) || '{"active":false}') as Wake,
			deadlines: [
				...(routine === undefined ? [] : [routine]),
				...(await liveCodingRuns(sql, botId)).map((run) => run.startedAt + RUN_LIMIT_MS + 1),
			],
		};
	});
	await armBotAlarm(config.jobs, { botId, accountId }, wake, deadlines);
}
