// my_routines (spec section 12): the bot schedules its own routines and reminders, lists them, and changes or cancels
// those it made. It never changes the owner's routines: their grants were the owner's decision. Its routines carry no
// grant (it acts as a run the owner started would, asking where it must), and a run that read outside text may not
// schedule anything. A routine that runs until an outcome (the owner's or its own) is the bot's to finish once the
// outcome is reached: finishing only stops work, and the chat says why. The chat shows every change. Copied from the
// Worker's BotObject (#myRoutinesTool); its edges
// changed from the object to `RoutineToolContext`.
import { isReminder, type Routine, type Trigger } from "@knightcode/bots-protocol";
import type { Database, Sql } from "@knightcode/bots-ports";
import { defineTool, type ToolRegistration } from "@knightcode/durable";
import { bool, lit, obj, opt, str, union } from "@knightcode/schema";
import { addCard, addHostEntry } from "../threads/host-entries.ts";
import { QUIET_TAKEN } from "../threads/live-view.ts";
import { parseCron } from "./schedule.ts";
import { type RoutineInput, RoutineStore } from "./store.ts";
import { indexRoutine } from "./triggers.ts";
import { setRunVerdict } from "./verdict.ts";

/** What the tool runs on: the bot's routines, whether its run read outside text, and what follows a change. */
export interface RoutineToolContext {
	database: Database;
	accountId: string;
	botId: string;
	/** Whether outside text started or entered the run going now. */
	outside(): Promise<boolean>;
	/**
	 * A routine changed: the bot's alarm follows its schedules, and its chat shows the note. `appEvents`: an app event
	 * was added or removed, so the provider's registrations follow too.
	 */
	changed(appEvents: boolean): Promise<void>;
	/**
	 * The routine run going on in conversation `conversationId`, if one is: its request id, whether it is the owner's
	 * Test run, and its lane (the bot's chat, or beside it). Undefined where no routine runs.
	 */
	routineRun?(conversationId: string): Promise<RoutineRunHere | undefined>;
	/** The run in the bot's chat ends with nothing new: its answer is not previewed or pushed. */
	quieted?(): void;
}

/** A routine run as my_routines sees it from inside. */
export type RoutineRunHere = { requestId: string; test: boolean; lane: "chat" | "alongside" };

const MAX_OWN = 20;

const say = (value: string, isError = false) => ({
	output: [{ type: "text" as const, text: value }],
	...(isError ? { isError } : {}),
});

function describe(routine: Routine): string {
	const when = routine.triggers
		.map((trigger) =>
			trigger.kind === "schedule"
				? trigger.cron
					? `cron "${trigger.cron}" ${trigger.timeZone}`
					: `once at ${new Date(trigger.at ?? 0).toISOString()}`
				: trigger.kind,
		)
		.join(", ");
	const next = routine.nextRunAt ? `; next ${new Date(routine.nextRunAt).toISOString()}` : "";
	const state = routine.ended
		? `ended: ${routine.ended}`
		: routine.active
			? "on"
			: isReminder(routine.triggers) && routine.lastRunAt
				? "done"
				: "paused";
	const ends = routine.endsAt ? `; ends ${new Date(routine.endsAt).toISOString()}` : "";
	const until = routine.until ? `; until: ${routine.until}` : "";
	const tell = routine.tellOnly ? "; only reports" : "";
	const busy = routine.whenBusy === "wait" ? "; waits while you are busy" : "";
	return `- ${routine.id} "${routine.name}" (${state}; ${when || "no trigger"}${next}${ends}${until}${tell}${busy}; ${routine.madeByBot ? "yours" : "the owner's, read only"}): ${routine.prompt.slice(0, 200)}`;
}

/** An end time from the tool's `ends` argument: undefined when not given, a string when it is not a future time. */
function endTime(ends: string | undefined): number | null | undefined | string {
	if (ends === undefined) return undefined;
	if (ends.trim() === "" || ends.trim().toLowerCase() === "none") return null;
	const at = Date.parse(ends);
	return Number.isFinite(at) && at > Date.now()
		? at
		: "`ends` must be a future ISO time such as 2026-12-31T18:00:00Z, or none.";
}

/** A schedule trigger from the tool's arguments, or why they do not make one. */
function schedule(args: {
	cron?: string | undefined;
	at?: string | undefined;
	timeZone?: string | undefined;
}): Trigger | string {
	const timeZone = args.timeZone?.trim() || "UTC";
	try {
		new Intl.DateTimeFormat("en", { timeZone });
	} catch {
		return `${timeZone} is not a time zone; use an IANA name such as Europe/London.`;
	}
	if (args.cron?.trim()) {
		try {
			parseCron(args.cron);
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		}
		return { kind: "schedule", cron: args.cron.trim(), timeZone };
	}
	const at = args.at ? Date.parse(args.at) : Number.NaN;
	if (!Number.isFinite(at) || at <= Date.now())
		return "Give `cron` (five fields), or `at` as a future ISO time such as 2026-12-01T09:00:00Z.";
	return { kind: "schedule", at, timeZone };
}

/** The my_routines tool for one bot. */
export function myRoutinesTool(context: RoutineToolContext): ToolRegistration {
	const { database, accountId, botId } = context;
	/**
	 * One change in the account's scope: the store, the routing rows, and what the chat shows: a note, or for a routine
	 * just scheduled its card (`card`), which follows the routine's state and can pause or undo it.
	 */
	const change = async <T>(
		note: string,
		work: (store: RoutineStore, sql: Sql) => Promise<{ value: T; appEvents: boolean }>,
		card?: (value: T) => { routineId: string; name: string },
	): Promise<T> => {
		const result = await database.account(accountId, async (sql) => {
			const done = await work(new RoutineStore(sql, accountId, botId), sql);
			if (card) await addCard(sql, accountId, botId, { type: "routine", botId, ...card(done.value) });
			else
				await addHostEntry(sql, accountId, botId, {
					kind: "event",
					id: `event-${crypto.randomUUID()}`,
					text: note,
					createdAt: Date.now(),
				});
			return done;
		});
		await context.changed(result.appEvents);
		return result.value;
	};
	return defineTool({
		name: "my_routines",
		description:
			"Your routines (prompts you run on a schedule). action list: all of them, with ids. create: needs name, prompt, and cron (five fields, in timeZone) or at (one ISO time, a reminder); optional ends (ISO time: no run after it) and until (an outcome: it runs until that is reached). update: id plus any of name, prompt, cron/at, timeZone, active (false pauses), ends (none clears), until. cancel: id. finish: id and reached (what was reached), for a routine that runs until an outcome, once the outcome is reached. record: id and value (what this run checked: a price, a count, a status), with summary and source (its link), so the next run compares with it. Inside a routine run only: nothing_new, when the run found nothing the owner needs to hear and changed nothing (nothing is shown or sent); failed, with reason, when its task could not be done (the run shows as failed). You may change or cancel only routines you made; ask the owner for theirs.",
		deferred: true,
		parameters: obj({
			action: union([
				lit("list"),
				lit("create"),
				lit("update"),
				lit("cancel"),
				lit("finish"),
				lit("record"),
				lit("nothing_new"),
				lit("failed"),
			]),
			id: opt(str()),
			name: opt(str()),
			prompt: opt(str()),
			cron: opt(str()),
			at: opt(str({ description: "ISO time, for a one-off reminder" })),
			timeZone: opt(str({ description: "IANA time zone; UTC when left out" })),
			active: opt(bool()),
			ends: opt(str({ description: "ISO time after which no run starts; none clears it" })),
			until: opt(str({ description: "The outcome it runs until, in the owner's words" })),
			reached: opt(str({ description: "For finish: what was reached" })),
			value: opt(str({ description: "For record: the value this run checked, as the next run should compare it" })),
			summary: opt(str({ description: "For record: what the value means, in a few words" })),
			source: opt(str({ description: "For record: where it was read (a link)" })),
			reason: opt(str({ description: "For failed: why the task could not be done, in a sentence" })),
		}),
		execute: async (args, api) => {
			if (args.action === "nothing_new" || args.action === "failed") {
				const run = await context.routineRun?.(String(api.conversationId));
				if (!run)
					return say(
						`${args.action} is only for a routine run, and none is running here: answer the owner as usual.`,
						true,
					);
				if (args.action === "failed") {
					const reason = args.reason?.trim();
					if (!reason) return say("failed needs the reason the task could not be done.", true);
					await database.account(accountId, (sql) =>
						setRunVerdict(sql, accountId, botId, run.requestId, { failed: reason }),
					);
					return say(
						"Noted: this run shows as failed, with that reason. Now end with your report: what you tried, what stopped you, and what the owner can do.",
					);
				}
				// The owner started a Test run to see its answer.
				if (run.test) return say("This is the owner's Test run: they are watching it, so answer with your report.");
				const kept = await database.account(accountId, (sql) =>
					setRunVerdict(sql, accountId, botId, run.requestId, { quiet: true }),
				);
				if ("failed" in kept) return say("This run already reported a failure, so its report shows: end with it.");
				if (run.lane === "chat") context.quieted?.();
				return say(`${QUIET_TAKEN} End now: reply with exactly PASS.`);
			}
			const routines = await database.account(accountId, (sql) => new RoutineStore(sql, accountId, botId).list());
			if (args.action === "list")
				return say(routines.length ? routines.map(describe).join("\n") : "You have no routines.");
			// A schedule outlives the run: text from outside must not plant one (cancelling stays allowed).
			if ((args.action === "create" || args.action === "update") && (await context.outside()))
				return say(
					"You read outside text in this run, so you cannot schedule or change routines now. Ask the owner, or do it in a run they start.",
					true,
				);
			if (args.action === "create") {
				if (!args.name?.trim() || !args.prompt?.trim()) return say("A routine needs a name and a prompt.", true);
				if (routines.filter((routine) => routine.madeByBot).length >= MAX_OWN)
					return say(`You already have ${MAX_OWN} routines of your own; cancel one first.`, true);
				const trigger = schedule(args);
				if (typeof trigger === "string") return say(trigger, true);
				const endsAt = endTime(args.ends);
				if (typeof endsAt === "string") return say(endsAt, true);
				const name = args.name;
				const prompt = args.prompt;
				const routine = await change(
					`Scheduled the routine "${name.trim().slice(0, 120)}"`,
					async (store, sql) => {
						const created = await store.create(
							{
								name,
								prompt,
								triggers: [trigger],
								grant: { actions: [], targets: [], limits: {} },
								...(endsAt ? { endsAt } : {}),
								...(args.until?.trim() ? { until: args.until } : {}),
							},
							{ madeByBot: true },
						);
						return { value: created, appEvents: await indexRoutine(sql, created, accountId) };
					},
					(created) => ({ routineId: created.id, name: created.name }),
				);
				return say(`Scheduled.\n${describe(routine)}`);
			}
			const routine = routines.find((candidate) => candidate.id === args.id);
			if (!routine) return say(`No routine ${args.id ?? ""}. List them first.`, true);
			// A run's check only tells the next run what to compare with, so it is saved on any routine the run belongs to.
			if (args.action === "record") {
				const value = args.value?.trim();
				if (!value) return say("record needs the value this run checked.", true);
				await database.account(accountId, (sql) =>
					new RoutineStore(sql, accountId, botId).recordCheck(routine.id, {
						value: value.slice(0, 500),
						...(args.summary?.trim() ? { summary: args.summary.trim().slice(0, 500) } : {}),
						...(args.source?.trim() ? { source: args.source.trim().slice(0, 2048) } : {}),
						at: Date.now(),
					}),
				);
				return say(`Saved. The next run of "${routine.name}" compares with ${value.slice(0, 120)}.`);
			}
			// Finishing only stops work, so it reaches the owner's routines too, but only one that runs until an outcome.
			if (args.action === "finish") {
				if (!routine.until)
					return say(
						`"${routine.name}" does not run until an outcome; ${routine.madeByBot ? "cancel it" : "ask the owner to turn it off"} instead.`,
						true,
					);
				if (!routine.active) return say(`"${routine.name}" has already ended.`);
				const reached = (args.reached?.trim() || routine.until).slice(0, 240);
				await change(`Finished the routine "${routine.name}": ${reached}`, async (store, sql) => {
					const ended = await store.end(routine.id, `Reached: ${reached}`);
					// Its event routes go with it, as when it is turned off.
					return { value: undefined, appEvents: ended ? await indexRoutine(sql, ended, accountId) : false };
				});
				return say(`Finished "${routine.name}". It will not run again.`);
			}
			if (!routine.madeByBot) return say(`"${routine.name}" is the owner's routine; ask them to change it.`, true);
			if (args.action === "cancel") {
				await change(`Cancelled the routine "${routine.name}"`, async (store, sql) => {
					const { rows } = await sql.query(
						"SELECT 1 FROM routine_triggers WHERE routine_id = $1 AND kind = 'composio'",
						[routine.id],
					);
					await store.delete(routine.id);
					return { value: undefined, appEvents: rows.length > 0 };
				});
				return say(`Cancelled "${routine.name}".`);
			}
			const patch: Partial<RoutineInput> = {};
			if (args.name?.trim()) patch.name = args.name.trim().slice(0, 120);
			if (args.prompt?.trim()) patch.prompt = args.prompt.slice(0, 20_000);
			if (args.active !== undefined) patch.active = args.active;
			const endsAt = endTime(args.ends);
			if (typeof endsAt === "string") return say(endsAt, true);
			if (endsAt !== undefined) patch.endsAt = endsAt;
			if (args.until !== undefined) patch.until = args.until.trim() || null;
			if (args.cron?.trim() || args.at || args.timeZone) {
				const current = routine.triggers.find((trigger) => trigger.kind === "schedule");
				const trigger = schedule({
					cron: args.cron ?? (args.at ? undefined : current?.cron),
					at: args.at,
					timeZone: args.timeZone ?? current?.timeZone,
				});
				if (typeof trigger === "string") return say(trigger, true);
				patch.triggers = [trigger];
			}
			const updated = await change(`Changed the routine "${patch.name ?? routine.name}"`, async (store, sql) => {
				const saved = await store.update(routine.id, patch);
				return { value: saved, appEvents: await indexRoutine(sql, saved, accountId) };
			});
			return say(`Updated.\n${describe(updated)}`);
		},
	}) as ToolRegistration;
}
