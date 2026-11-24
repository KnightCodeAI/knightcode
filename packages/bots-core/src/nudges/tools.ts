// The tools of automatic preparation. The observer's (The reference project's read_source, proactive_issue and task): it reads sources,
// saves prepared work and starts a separate task in the bot's chat; it can change nothing itself. The chat's (The reference project's
// prepared_list and prepared_update): the bot shows prepared work, and only in a run the owner's own message started
// may it snooze, close, dismiss or rate a matter.
import { defineTool, type ToolRegistration } from "@knightcode/durable";
import { int, map, obj, oneOf, opt, str, unknown } from "@knightcode/schema";
import type { NudgeEngine } from "./engine.ts";

const text = (value: string, isError = false) => ({
	output: [{ type: "text" as const, text: value }],
	...(isError ? { isError } : {}),
});
const json = (value: unknown) => text(JSON.stringify(value));
const failed = (error: unknown) => text(error instanceof Error ? error.message : String(error), true);

/** What the observer's tools run against. */
export interface ObserverToolDeps {
	engine: NudgeEngine;
	/** The check running now; undefined outside a check. */
	check(): Promise<{ id: string; policy: string } | undefined>;
	/** Starts the task in the bot's chat, once per key; says whether it was new. */
	startTask(key: string, brief: string): Promise<"started" | "exists" | "quiet" | "unauthorized">;
}

/** read_source, proactive_issue and start_task. */
export function observerTools(deps: ObserverToolDeps): ToolRegistration[] {
	const inCheck = async <T>(work: (check: { id: string; policy: string }) => Promise<T>) => {
		const check = await deps.check();
		if (!check) return text("No preparation check is running.", true);
		try {
			return json(await work(check));
		} catch (error) {
			return failed(error);
		}
	};
	return [
		defineTool({
			name: "read_source",
			description:
				"Read one of your sources, read-only. input is {sourceId} for the next page of recent records, {sourceId,ids} for exact records, or for a source with tools:true {sourceId,query} to find its read tools and then {sourceId,tool,args} to run one.",
			parameters: obj({ input: map(unknown()) }),
			execute: (args, _api, context) =>
				inCheck((check) =>
					deps.engine.read(check.id, args.input, context.abortSignal ?? new AbortController().signal, {
						expectedPolicy: check.policy,
					}),
				),
		}) as ToolRegistration,
		defineTool({
			name: "proactive_issue",
			description:
				"Save, resolve, list or read prepared work. input.action save takes matterKey, primary {sourceId,id}, category, title, summary (the nudge), benefit, delayCost, draft (the complete result), unknowns[], sources [{sourceId,id,version}], impact low|medium|high, delivery private|offer, evidence strong|uncertain, deadline (ISO or null), nextCheck (ISO or null), materialChange none|deadline_advanced|condition_changed|new_option. resolve takes id and sources; read takes id; list takes nothing.",
			parameters: obj({ input: map(unknown()) }),
			execute: (args, _api, context) =>
				inCheck((check) =>
					deps.engine.save(check.id, args.input, check.policy, context.abortSignal ?? new AbortController().signal),
				),
		}) as ToolRegistration,
		defineTool({
			name: "start_task",
			description:
				"Start separate work in your chat with your normal tools, only for work notificationRule explicitly asks for (an outside action, question, approval, sign-in or long wait). Without such a rule, save the matter instead: the owner asks for any step. key is stable per source record and change: the same key never starts it twice. brief holds the checked facts and prepared work. Every outward step of it waits for the owner's approval.",
			parameters: obj({ key: str({ minLength: 1, maxLength: 200 }), brief: str({ minLength: 1, maxLength: 8000 }) }),
			execute: async (args) => {
				if (!(await deps.check())) return text("No preparation check is running.", true);
				const started = await deps.startTask(args.key, args.brief);
				return text(
					started === "started"
						? "Started in the chat."
						: started === "exists"
							? "A task with this key already exists."
							: started === "unauthorized"
								? "Not started: no notification rule asks for this work. Save it as a matter; the owner decides."
								: "Quiet hours: save the work as a matter now; start the task after they end.",
				);
			},
		}) as ToolRegistration,
	];
}

/** What the chat's tools run against. */
export interface PreparedToolDeps {
	engine: NudgeEngine;
	/** Whether the run now was started by the owner's own message (not a routine, another bot or outside text). */
	ownerStarted(): Promise<boolean>;
}

/** prepared_list and prepared_update, for the bot's chat. */
export function preparedTools(deps: PreparedToolDeps): ToolRegistration[] {
	return [
		defineTool({
			name: "prepared_list",
			description:
				"Work you prepared on your own (nudges): with no arguments the open matters, with id one matter's full draft and what still needs checking, with query matters by title. Use it when the owner answers a nudge.",
			deferred: true,
			parameters: obj({ id: opt(str({ maxLength: 100 })), query: opt(str({ maxLength: 200 })) }),
			execute: async (args) => {
				try {
					return json(await deps.engine.prepared(args));
				} catch (error) {
					return failed(error);
				}
			},
		}) as ToolRegistration,
		defineTool({
			name: "prepared_update",
			description:
				"The owner's answer to prepared work, only when their own words ask: snooze (minutes, 15 to 10080), handled (they did it), dismiss (not interested), useful or not_useful (feedback, the matter stays). To send or do the prepared work, do it with your normal tools instead.",
			deferred: true,
			parameters: obj({
				id: str({ minLength: 1, maxLength: 100 }),
				action: oneOf(["snooze", "handled", "dismiss", "useful", "not_useful"] as const),
				minutes: opt(int({ minimum: 15, maximum: 10_080 })),
			}),
			execute: async (args) => {
				if (!(await deps.ownerStarted()))
					return text("Only a run started by the owner's own message can change prepared work.", true);
				try {
					if (args.action === "snooze") {
						if (args.minutes === undefined) return text("snooze needs minutes.", true);
						return json(await deps.engine.control(args.id, { action: "snooze", minutes: args.minutes }));
					}
					return json(await deps.engine.control(args.id, { action: args.action }));
				} catch (error) {
					return failed(error);
				}
			},
		}) as ToolRegistration,
	];
}
