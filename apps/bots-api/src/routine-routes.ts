// The routines' routes (spec section 12): a bot's routines and their runs in Activity, a test run, a webhook's URL,
// and the cost of a watch. Copied from the Worker's api/work.ts (listRoutines to stopRun) and the BotObject methods
// behind them; their edges changed from the bot object to bots-core's routines in the account's scope and the
// routines' firing on Node. Each change re-indexes the routine's events and re-arms its bot's alarm.
import { type BotRoutinesConfig, dispatchEvent, fireRoutine, rearmBot, routinesChanged, stopCodingRun, wakeRun } from "@knightcode/bots-adapters";
import { codingClientRuns, codingRun } from "@knightcode/bots-core/runs";
import { accountAllows } from "@knightcode/bots-core/billing";
import type { Principal } from "@knightcode/bots-core/auth";
import { accountBotIds, BotError, meta, ownedBot } from "@knightcode/bots-core/bots";
import {
	CALENDAR_SPAN_MS,
	clientRuns,
	feedState,
	filterPath,
	indexRoutine,
	mintFeed,
	mintWebhook,
	RoutineConflict,
	routineCalendar,
	routineNow,
	RoutineStore,
	stopFeed,
	webhookEventOf,
	webhookSkip,
} from "@knightcode/bots-core/routines";
import type { Sql } from "@knightcode/bots-ports";
import type { Run } from "@knightcode/bots-protocol";
import type { Handlers, RouteDependencies } from "./routes.ts";
import { HttpError } from "./routes.ts";

/** What the routine routes need besides the shared dependencies. */
export interface RoutineRoutes {
	config: BotRoutinesConfig;
	appOrigin: string;
}

const inAccount = <T>(deps: RouteDependencies, principal: Principal, work: (sql: Sql) => Promise<T>): Promise<T> =>
	deps.database.account(principal.accountId, async (sql) => {
		try {
			return await work(sql);
		} catch (error) {
			if (error instanceof BotError) throw new HttpError(error.status, error.code, error.message);
			throw error;
		}
	});

const notFound = (what: string) => new HttpError(404, "not_found", `no ${what}`);

/** The bot holding routine `id` (another account's routine is indistinguishable from none). */
async function routineBot(sql: Sql, id: string): Promise<string> {
	const { rows } = await sql.query<{ bot_id: string }>("SELECT bot_id FROM routines WHERE id = $1", [id]);
	if (!rows[0]) throw notFound(`routine ${id}`);
	return rows[0].bot_id;
}

/** A bot's runs as Activity shows them. */
async function botRuns(sql: Sql, accountId: string, botId: string, routineId?: string): Promise<Run[]> {
	const store = new RoutineStore(sql, accountId, botId);
	const ids = routineId ? [routineId] : (await store.list()).map((routine) => routine.id);
	const runs = (await Promise.all(ids.map((id) => store.runs(id)))).flat();
	return clientRuns(botId, runs, (await meta(sql, botId, "status")) === "working");
}

/**
 * A routine changed: its bot's alarm follows its schedules, and when an app event was added or removed the provider's
 * registrations follow too (behind the answer; a failure is tried again by the worker).
 */
async function changed(deps: RouteDependencies, principal: Principal, botId: string, appEvents: boolean): Promise<void> {
	await rearmBot(deps.routineRoutes.config, principal.accountId, botId);
	await routinesChanged(deps.routineRoutes.config.pool, principal.accountId, botId);
	if (appEvents) void deps.connectorRoutes.connectors(principal.accountId).syncAppTriggers();
}

/** Hours of computer a day a file or command watch may cost (the Worker's watch.ts; a check keeps it up 10 minutes). */
const computerHoursPerDay = (everyMinutes: number) => Math.round(((24 * 60) / Math.max(everyMinutes, 60)) * (10 / 60) * 10) / 10;

export const ROUTINE_HANDLERS: Handlers = {
	listRoutines: async (deps, principal, { botId }) =>
		inAccount(deps, principal, async (sql) => {
			const ids = botId ? [await ownedBot(sql, botId)] : await accountBotIds(sql);
			const routines = [];
			for (const id of ids) routines.push(...(await new RoutineStore(sql, principal.accountId, id).list()));
			return { routines };
		}),
	routineCalendar: async (deps, principal, { from, to }) => {
		if (!(to > from) || to - from > CALENDAR_SPAN_MS) throw new HttpError(400, "invalid", "give a span of up to six weeks");
		return inAccount(deps, principal, async (sql) => {
			const routines = [];
			for (const id of await accountBotIds(sql)) routines.push(...(await new RoutineStore(sql, principal.accountId, id).list()));
			return { runs: routineCalendar(routines, from, to) };
		});
	},
	routineFeed: async (deps, principal) => {
		const state = await inAccount(deps, principal, (sql) => feedState(sql, principal.accountId));
		return state ? { on: true, ...state } : { on: false };
	},
	mintRoutineFeed: async (deps, principal) =>
		inAccount(deps, principal, (sql) => mintFeed(sql, principal.accountId, deps.routineRoutes.appOrigin)),
	stopRoutineFeed: async (deps, principal) => {
		await inAccount(deps, principal, (sql) => stopFeed(sql, principal.accountId));
		return { ok: true };
	},
	getRoutine: async (deps, principal, { id }) =>
		inAccount(deps, principal, async (sql) => {
			const routine = await new RoutineStore(sql, principal.accountId, await routineBot(sql, id)).get(id);
			if (!routine) throw notFound(`routine ${id}`);
			return routine;
		}),
	createRoutine: async (deps, principal, { botId, ...fields }) => {
		const routine = await inAccount(deps, principal, async (sql) => {
			const created = await new RoutineStore(sql, principal.accountId, await ownedBot(sql, botId)).create(fields);
			return { created, appEvents: await indexRoutine(sql, created, principal.accountId) };
		});
		await changed(deps, principal, botId, routine.appEvents);
		return routine.created;
	},
	updateRoutine: async (deps, principal, { id, ifUpdatedAt, ...patch }) => {
		const routine = await inAccount(deps, principal, async (sql) => {
			const store = new RoutineStore(sql, principal.accountId, await routineBot(sql, id));
			const fields = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
			try {
				const saved = await store.update(id, fields, ifUpdatedAt);
				return { saved, appEvents: await indexRoutine(sql, saved, principal.accountId) };
			} catch (error) {
				if (error instanceof RoutineConflict)
					throw new HttpError(409, "conflict", "This routine changed since you opened it (in another tab, or by the bot). Reload it to see the latest, then make your change again.");
				throw error;
			}
		});
		await changed(deps, principal, routine.saved.botId, routine.appEvents);
		return routine.saved;
	},
	deleteRoutine: async (deps, principal, { id }) => {
		const { botId, appEvents } = await inAccount(deps, principal, async (sql) => {
			const bot = await routineBot(sql, id);
			const { rows } = await sql.query("SELECT 1 FROM routine_triggers WHERE routine_id = $1 AND kind = 'composio'", [id]);
			await new RoutineStore(sql, principal.accountId, bot).delete(id);
			return { botId: bot, appEvents: rows.length > 0 };
		});
		await changed(deps, principal, botId, appEvents);
		return { ok: true };
	},
	/** Runs a routine now, as its schedule would; the run as the client sees it. */
	testRoutine: async (deps, principal, { id }) => {
		const routine = await inAccount(deps, principal, async (sql) => new RoutineStore(sql, principal.accountId, await routineBot(sql, id)).get(id));
		if (!routine) throw notFound(`routine ${id}`);
		if (!(await inAccount(deps, principal, (sql) => accountAllows(sql, principal.accountId, "routines"))))
			throw new HttpError(402, "plan", "Your plan has lapsed: routines are paused until you subscribe again.");
		await fireRoutine(deps.routineRoutes.config, principal.accountId, routine, { firedAt: routineNow(), title: `Test run of ${routine.name}`, startedBy: "routine", lateMs: 0, test: true });
		const [run] = await inAccount(deps, principal, (sql) => botRuns(sql, principal.accountId, routine.botId, routine.id));
		if (!run) throw new HttpError(429, "rate_limited", "This routine ran too often in the last minute.");
		return run;
	},
	mintWebhook: async (deps, principal, { id }) =>
		inAccount(deps, principal, async (sql) => {
			const botId = await routineBot(sql, id);
			const store = new RoutineStore(sql, principal.accountId, botId);
			const routine = (await store.get(id))!;
			const minted = await mintWebhook(sql, { routineId: id, botId, accountId: principal.accountId, origin: deps.routineRoutes.appOrigin });
			// The new URL takes the place of the editor's "webhook" placeholder and of any earlier URL, which no longer works;
			// the event type and filters set on it stay.
			const kept = routine.triggers.find((existing) => existing.kind === "webhook");
			const trigger = { ...kept, kind: "webhook" as const, id: minted.id };
			const saved = await store.update(id, { triggers: [...routine.triggers.filter((existing) => existing.kind !== "webhook"), trigger] });
			return { trigger, url: minted.url, updatedAt: saved.updatedAt };
		}),
	testWebhook: async (deps, principal, { id }) => {
		const routine = await inAccount(deps, principal, async (sql) => new RoutineStore(sql, principal.accountId, await routineBot(sql, id)).get(id));
		if (!routine) throw notFound(`routine ${id}`);
		const trigger = routine.triggers.find((existing): existing is Extract<typeof existing, { kind: "webhook" }> => existing.kind === "webhook" && Boolean(existing.id));
		if (!trigger?.id) throw new HttpError(400, "bad_request", "Get the webhook URL first, then save the routine.");
		if (!routine.active) return { fired: 0, ignored: "The routine is paused or has ended." };
		// A body the routine's type and filters take, so the test shows the routine runs.
		const body: Record<string, unknown> = { type: trigger.eventType ?? "test", test: true };
		for (const filter of trigger.filters ?? []) {
			const parts = filterPath(filter.path).split(".");
			let at = body;
			for (const part of parts.slice(0, -1)) at = (at[part] = typeof at[part] === "object" && at[part] !== null ? at[part] : {}) as Record<string, unknown>;
			at[parts.at(-1)!] = filter.equals;
		}
		const event = webhookEventOf({
			id: trigger.id,
			body: JSON.stringify(body, null, 2),
			headers: { "webhook-id": `test-${crypto.randomUUID()}` },
			sender: "the owner's test event",
		});
		const fired = await dispatchEvent(deps.routineRoutes.config, event);
		if (fired > 0) return { fired };
		const reason = webhookSkip(trigger, event);
		return { fired, ignored: reason ? `Not run: ${reason}.` : "This routine ran too often in the last minute." };
	},
	estimateWatch: async (_deps, _principal, { trigger }) => ({
		computerHoursPerMonth: trigger.kind === "watch" && trigger.target !== "connector" ? Math.round(computerHoursPerDay(trigger.everyMinutes) * 30 * 10) / 10 : 0,
	}),

	// A bot's routine runs, and its coding tasks (long work it did for the owner) unless one routine's runs are asked for.
	listRuns: async (deps, principal, filter) =>
		inAccount(deps, principal, async (sql) => {
			const ids = filter.botId ? [await ownedBot(sql, filter.botId)] : await accountBotIds(sql);
			const runs = [];
			for (const id of ids) {
				runs.push(...(await botRuns(sql, principal.accountId, id, filter.routineId)));
				if (!filter.routineId) runs.push(...(await codingClientRuns(sql, id)));
			}
			return {
				runs: runs
					.filter((run) => (filter.status === undefined || run.status === filter.status) && (filter.from === undefined || run.startedAt >= filter.from) && (filter.to === undefined || run.startedAt <= filter.to))
					.sort((a, b) => b.startedAt - a.startedAt),
			};
		}),
	stopRun: async (deps, principal, { id }) => {
		// A coding task: its run ends and nothing more is pushed.
		const coding = await inAccount(deps, principal, async (sql) => {
			const found = await codingRun(sql, id);
			return found && (await codingClientRuns(sql, found.botId)).find((candidate) => candidate.id === id);
		});
		if (coding) {
			if (coding.status === "running") await stopCodingRun(deps.codingRoutes.config, principal.accountId, id);
			return { ...coding, status: "stopped" as const, endedAt: Date.now() };
		}
		const run = await inAccount(deps, principal, async (sql) => {
			const { rows } = await sql.query<{ bot_id: string; routine_id: string }>("SELECT bot_id, routine_id FROM routine_runs WHERE id = $1", [id]);
			if (!rows[0]) throw notFound(`run ${id}`);
			return (await botRuns(sql, principal.accountId, rows[0].bot_id)).find((candidate) => candidate.id === id);
		});
		if (!run) throw notFound(`run ${id}`);
		// A run that already ended stays as it ended.
		if (run.status !== "running") return run;
		await wakeRun(deps.pool, deps.routineRoutes.config.runner(), principal.accountId, run.botId, { kind: "stop", requestId: crypto.randomUUID() });
		return { ...run, status: "stopped" as const, endedAt: Date.now() };
	},
};
