// Saved steps: a browser task the bot has done once (sign in to a site, download this month's statement, file a form)
// kept as the steps that worked, so the next time it replays them in one call, without asking its model at each step.
// While the bot works its browser, a recorder keeps each step that succeeded: an address opened, or an act on an
// element known by its role and name (refs change from one visit to the next, names mostly do not). The bot saves the
// recording under a label when the owner will want the task again; a replay runs each step through the bot's own
// browser tools (checks, the computer card and site rules apply to each), finding each element again by role and name,
// and stops where the page no longer matches, with the page as it is, so the bot can carry on by hand.
import { defineTool, type ToolRegistration } from "@knightcode/durable";
import { map, num, obj, opt, str } from "@knightcode/schema";
import { END_TURN } from "../actions/action-tools.ts";
import type { Sql } from "@knightcode/bots-ports";
import type { SavedSteps as SavedStepsView } from "@knightcode/bots-protocol";
import { meta, setMeta } from "../bots/bots.ts";

/** An element as the page view names it: `[12] button "Sign in"`. */
export type StepTarget = { role: string; name: string };

/** One saved step. Typed text may hold `{{placeholder}}`s, filled at replay. */
export type SavedStep =
	| { kind: "open"; url: string }
	| { kind: "back" }
	| {
			kind: "act";
			do: string;
			/** The element; "page" for a scroll, "dialog" for a dialog's answer. */
			target: StepTarget | "page" | "dialog";
			text?: string;
			to?: StepTarget;
			vaultItem?: string;
			field?: string;
			/** Typed a secret by hand: never kept; a replay pauses here for the bot to fill it from the vault. */
			secret?: true;
	  }
	| { kind: "wait"; text?: string; url?: string };

/** A saved recording. */
export interface SavedSteps {
	id: string;
	label: string;
	/** What it does, in a line. */
	description?: string;
	/** The site its first address opens. */
	site?: string;
	steps: SavedStep[];
	/** The placeholders its typed text holds, which a replay must be given. */
	placeholders: string[];
	savedAt: number;
	replays: number;
	lastReplayAt?: number;
	/** How its last replay went: done, or the step it stopped at (1-based) and why. */
	lastOutcome?: { ok: true } | { ok: false; step: number; reason: string };
}

/** The most saved recordings one bot keeps, and steps in one. */
export const SAVED_STEPS_MAX = 50;
export const SAVED_STEP_COUNT_MAX = 80;
const LABEL_MAX = 80;

const ELEMENT = /^\s*(?:\+\s+)?\s*\[(\d+)\]\s+(\S+)(?:\s+"([^"]*)")?/;
/** Fields whose typed text is a secret: never saved as typed, a placeholder instead. */
const SECRET_FIELD = /pass(?:word|code|phrase)?|\bpin\b|one.?time|otp|verification|security code|cvc|cvv|card number/i;

/** The elements a page view (or the changes after a step) shows, by ref. Lines for gone elements are skipped. */
export function elementsOf(view: string): Map<string, StepTarget> {
	const found = new Map<string, StepTarget>();
	for (const line of view.split("\n")) {
		if (/^\s*-\s+\[/.test(line)) continue;
		const match = ELEMENT.exec(line);
		if (match) found.set(match[1]!, { role: match[2]!, name: match[3] ?? "" });
	}
	return found;
}

/** Whether a result's text is a whole page view (its elements listed), not changes on the same page or a word that
 * nothing changed. */
const isWholePage = (text: string) => /^Elements:\s*$/m.test(text);

/** The text of a tool's result. */
const textOf = (result: { output?: { type: string; text?: string }[] }) =>
	(result.output ?? []).flatMap((part) => (part.type === "text" && part.text ? [part.text] : [])).join("\n");

/**
 * Keeps the steps that succeeded in the bot's browser during one run. `see` and `record` are called with each browser
 * tool's call and result; `clear` when a new run starts.
 */
export class StepRecorder {
	#refs = new Map<string, StepTarget>();
	#steps: SavedStep[] = [];

	/** The steps kept so far. */
	steps(): SavedStep[] {
		return [...this.#steps];
	}

	clear(): void {
		this.#refs.clear();
		this.#steps = [];
	}

	/** The elements a result shows: a whole page replaces what was known; changes add to it. */
	see(text: string): void {
		if (isWholePage(text)) this.#refs.clear();
		for (const [ref, target] of elementsOf(text)) this.#refs.set(ref, target);
	}

	/** One browser tool's call and its result. */
	record(
		tool: string,
		args: Record<string, unknown>,
		result: { output?: { type: string; text?: string }[]; isError?: boolean },
	): void {
		const text = textOf(result);
		if (!result.isError) {
			const steps =
				tool === "browser_navigate"
					? [String(args.url) === "back" ? { kind: "back" as const } : { kind: "open" as const, url: String(args.url) }]
					: tool === "browser_act"
						? [this.#act(args)]
						: tool === "browser_steps" && Array.isArray(args.steps)
							? (args.steps as Record<string, unknown>[]).map((step) => this.#act(step))
							: tool === "browser_page" && args.action === "wait"
								? [
										{
											kind: "wait" as const,
											...(args.text ? { text: String(args.text) } : {}),
											...(args.url ? { url: String(args.url) } : {}),
										},
									]
								: tool === "browser_page" && args.action === "new_tab" && args.url
									? [{ kind: "open" as const, url: String(args.url) }]
									: [];
			for (const step of steps) if (step && this.#steps.length < SAVED_STEP_COUNT_MAX) this.#steps.push(step);
		}
		this.see(text);
	}

	#act(args: Record<string, unknown>): SavedStep | undefined {
		const ref = String(args.ref ?? "");
		const doing = String(args.do ?? "");
		const target = ref === "page" || ref === "dialog" ? ref : this.#refs.get(ref);
		if (!target || !doing) return undefined;
		const to = args.to === undefined ? undefined : this.#refs.get(String(args.to));
		const text = args.text === undefined ? undefined : String(args.text);
		// A secret typed by hand is never kept: a replay pauses there for the vault.
		const secret =
			text !== undefined && doing === "type" && typeof target === "object" && SECRET_FIELD.test(target.name);
		return {
			kind: "act",
			do: doing,
			target,
			...(secret ? { secret: true as const } : text !== undefined ? { text } : {}),
			...(to ? { to } : {}),
			...(args.vaultItem ? { vaultItem: String(args.vaultItem) } : {}),
			...(args.field ? { field: String(args.field) } : {}),
		};
	}
}

const placeholderName = (name: string) =>
	name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "_")
		.replace(/^_|_$/g, "")
		.slice(0, 30) || "value";

/** The placeholders in a recording's typed text. */
export function placeholdersOf(steps: readonly SavedStep[]): string[] {
	const names = new Set<string>();
	for (const step of steps)
		if (step.kind === "act" && step.text)
			for (const match of step.text.matchAll(/\{\{(\w+)\}\}/g)) names.add(match[1]!);
	return [...names];
}

/** A step in a line, for the owner and the bot: `click button "Sign in"`. */
export function stepLine(step: SavedStep): string {
	const named = (target: StepTarget | "page" | "dialog") =>
		typeof target === "string" ? `the ${target}` : `${target.role}${target.name ? ` "${target.name}"` : ""}`;
	switch (step.kind) {
		case "open":
			return `open ${step.url}`;
		case "back":
			return "go back";
		case "wait":
			return `wait for ${step.text ? `"${step.text}"` : (step.url ?? "the page")}`;
		case "act": {
			const what = step.vaultItem
				? ` (${step.field ?? "value"} from the vault)`
				: step.secret
					? " (a secret, filled from the vault)"
					: step.text
						? ` "${step.text}"`
						: "";
			return `${step.do.replace("_", " ")} ${named(step.target)}${step.to ? ` onto ${named(step.to)}` : ""}${what}`;
		}
	}
}

/**
 * A recording to save: the run's steps, with typed text the bot names turned into placeholders (`inputs`: typed text
 * to its placeholder name). Undefined, with why, when there is nothing to save.
 */
export function newSavedSteps(
	label: string,
	steps: readonly SavedStep[],
	{
		description,
		inputs,
		now = Date.now(),
	}: { description?: string; inputs?: Record<string, string>; now?: number } = {},
): SavedSteps | { error: string } {
	const name = label.replace(/\s+/g, " ").trim().slice(0, LABEL_MAX);
	if (!name) return { error: "Give the steps a label." };
	if (steps.length === 0)
		return { error: "No browser steps were taken in this task yet: do the task in your browser first, then save it." };
	const swapped = steps.map((step) => {
		if (step.kind !== "act" || step.text === undefined) return step;
		let text = step.text;
		for (const [typed, placeholder] of Object.entries(inputs ?? {}))
			if (typed && text.includes(typed)) text = text.replaceAll(typed, `{{${placeholderName(placeholder)}}}`);
		return { ...step, text };
	});
	const first = swapped.find((step) => step.kind === "open");
	let site: string | undefined;
	try {
		site = first ? new URL(first.url).host : undefined;
	} catch {}
	return {
		id: crypto.randomUUID(),
		label: name,
		...(description?.trim() ? { description: description.trim().slice(0, 200) } : {}),
		...(site ? { site } : {}),
		steps: swapped,
		placeholders: placeholdersOf(swapped),
		savedAt: now,
		replays: 0,
	};
}

/** The saved recording whose label matches `label` best: the same label (any case), else the one that contains it. */
export function findSaved(list: readonly SavedSteps[], label: string): SavedSteps | undefined {
	const wanted = label.trim().toLowerCase();
	return (
		list.find((saved) => saved.label.toLowerCase() === wanted) ??
		list.find(
			(saved) =>
				saved.label.toLowerCase().includes(wanted) || (wanted.length > 3 && wanted.includes(saved.label.toLowerCase())),
		)
	);
}

/** The bot's browser tools a replay runs, as the bot holds them (checks and guards applied). */
export type ReplayTools = Partial<
	Record<"browser_navigate" | "browser_snapshot" | "browser_act" | "browser_page", ToolRegistration>
>;

type ToolResult = { output?: { type: string; text?: string }[]; isError?: boolean; control?: unknown };

/** How a replay went. */
export type ReplayOutcome =
	| { ok: true; ran: number; page: string }
	/** Paused before a step that types a secret: the bot fills it from the vault, then replays from the next step. */
	| { ok: false; paused: true; ran: number; step: number; ref: string; page: string }
	| { ok: false; ran: number; step: number; reason: string; page: string; waits?: ToolResult };

/** The ref of the element now on the page that a step targets: the same role and name, else the same name. */
function refFor(refs: Map<string, StepTarget>, target: StepTarget): string | undefined {
	const all = [...refs.entries()].reverse();
	return (
		all.find(([, seen]) => seen.role === target.role && seen.name === target.name)?.[0] ??
		(target.name ? all.find(([, seen]) => seen.name === target.name)?.[0] : undefined)
	);
}

/** Runs a recording's steps, from step `from` (1-based), through the bot's browser tools; `values` fill its placeholders. */
export async function replaySteps(
	saved: SavedSteps,
	values: Record<string, string>,
	tools: ReplayTools,
	from = 1,
): Promise<ReplayOutcome> {
	const first = Math.max(0, Math.min(saved.steps.length, Math.floor(from) - 1));
	const refs = new Map<string, StepTarget>();
	let page = "";
	const see = (text: string) => {
		if (isWholePage(text)) refs.clear();
		for (const [ref, target] of elementsOf(text)) refs.set(ref, target);
		if (/^URL: /m.test(text)) page = text;
	};
	const call = async (name: keyof ReplayTools, args: Record<string, unknown>): Promise<ToolResult> => {
		const tool = tools[name];
		if (!tool) return { isError: true, output: [{ type: "text", text: `${name} is not available now.` }] };
		return (
			(await (tool.execute as (args: unknown, ...rest: unknown[]) => Promise<ToolResult>)(
				args,
				undefined,
				undefined,
			)) ?? {}
		);
	};
	const fill = (text: string) => text.replace(/\{\{(\w+)\}\}/g, (_, name: string) => values[name] ?? "");
	for (const [index, step] of saved.steps.entries()) {
		if (index < first) continue;
		const stopped = (reason: string, waits?: ToolResult): ReplayOutcome => ({
			ok: false,
			ran: index - first,
			step: index + 1,
			reason,
			page,
			...(waits ? { waits } : {}),
		});
		let result: ToolResult;
		if (step.kind === "open") result = await call("browser_navigate", { url: step.url });
		else if (step.kind === "back") result = await call("browser_navigate", { url: "back" });
		else if (step.kind === "wait")
			result = await call("browser_page", {
				action: "wait",
				...(step.text ? { text: step.text } : {}),
				...(step.url ? { url: step.url } : {}),
			});
		else {
			const find = async (target: StepTarget) => {
				let ref = refFor(refs, target);
				// Not in what the steps so far showed: look at the whole page once.
				if (!ref) {
					see(textOf(await call("browser_snapshot", {})));
					ref = refFor(refs, target);
				}
				return ref;
			};
			const ref = typeof step.target === "string" ? step.target : await find(step.target);
			if (!ref) return stopped(`${stepLine(step)}: that element is not on the page now.`);
			if (step.secret) return { ok: false, paused: true, ran: index - first, step: index + 1, ref, page };
			const to = step.to ? await find(step.to) : undefined;
			if (step.to && !to) return stopped(`${stepLine(step)}: where it goes is not on the page now.`);
			result = await call("browser_act", {
				ref,
				do: step.do,
				...(step.text !== undefined ? { text: fill(step.text) } : {}),
				...(to ? { to } : {}),
				...(step.vaultItem ? { vaultItem: step.vaultItem } : {}),
				...(step.field ? { field: step.field } : {}),
			});
		}
		if (result.control === END_TURN) return stopped("this step waits for the owner.", result);
		const text = textOf(result);
		if (result.isError) {
			see(text);
			return stopped(`${stepLine(step)}: ${text.split("\n")[0]?.slice(0, 300) || "it failed."}`);
		}
		see(text);
	}
	return { ok: true, ran: saved.steps.length - first, page };
}

/** Where a bot's saved recordings are kept, and what the tool does with them. */
export interface SavedStepsStore {
	list(): Promise<SavedSteps[]>;
	save(saved: SavedSteps): Promise<{ replaced: boolean } | { error: string }>;
	forget(id: string): Promise<boolean>;
	/** Notes a replay's outcome on the recording. */
	replayed(id: string, outcome: SavedSteps["lastOutcome"], at: number): Promise<void>;
}

export const SAVED_STEPS_DESCRIPTION =
	'Browser tasks you saved as steps, replayed in one call without working each step out again. action "save" keeps the browser steps you took in this task under a label (do it once a task the owner will want again worked; inputs turns text you typed into a placeholder a replay fills, {"Paris": "city"}; passwords are never kept); "replay" runs saved steps by label (values fills placeholders; from starts at a later step), pauses where a secret is typed so you fill it from the vault, and stops where the page no longer matches, so you carry on by hand; "list" shows them; "forget" removes one.';

/** The saved_steps tool. `recorder` holds this run's steps; `tools` are the bot's browser tools as it holds them. */
export function savedStepsTool(
	store: SavedStepsStore,
	recorder: () => StepRecorder,
	tools: () => ReplayTools,
	onSaved?: (saved: SavedSteps, replaced: boolean) => Promise<void>,
): ToolRegistration {
	const say = (text: string, isError = false) => ({
		output: [{ type: "text" as const, text }],
		...(isError ? { isError: true } : {}),
	});
	return defineTool({
		name: "saved_steps",
		description: SAVED_STEPS_DESCRIPTION,
		deferred: true,
		parameters: obj({
			action: str({ description: "save, replay, list or forget" }),
			label: opt(str({ description: "save/replay/forget: the steps' label, a few words" })),
			description: opt(str({ description: "save: what the steps do, in a line" })),
			inputs: opt(map(str(), { description: "save: typed text to a placeholder name" })),
			values: opt(map(str(), { description: "replay: placeholder name to the text to type" })),
			from: opt(num({ description: "replay: the step to start at (after you filled a secret by hand)" })),
		}),
		execute: async ({ action, label, description, inputs, values, from }) => {
			const list = await store.list();
			if (action === "list") {
				if (list.length === 0) return say("No saved steps yet.");
				return say(
					list
						.map(
							(saved) =>
								`- ${saved.label}${saved.site ? ` (${saved.site})` : ""}: ${saved.steps.length} steps${saved.placeholders.length ? `; values: ${saved.placeholders.join(", ")}` : ""}${saved.description ? `. ${saved.description}` : ""}`,
						)
						.join("\n"),
				);
			}
			if (!label?.trim()) return say("Give the label.", true);
			if (action === "save") {
				const made = newSavedSteps(label, recorder().steps(), {
					...(description ? { description } : {}),
					...(inputs ? { inputs } : {}),
				});
				if ("error" in made) return say(made.error, true);
				const kept = await store.save(made);
				if ("error" in kept) return say(kept.error, true);
				await onSaved?.(made, kept.replaced);
				return say(
					`Saved "${made.label}": ${made.steps.length} steps${made.placeholders.length ? `, filled at replay: ${made.placeholders.join(", ")}` : ""}.\n${made.steps.map((step, index) => `${index + 1}. ${stepLine(step)}`).join("\n")}`,
				);
			}
			const saved = findSaved(list, label);
			if (!saved)
				return say(
					`No saved steps called "${label}". ${list.length ? `There are: ${list.map((item) => item.label).join(", ")}.` : "There are none yet."}`,
					true,
				);
			if (action === "forget") {
				await store.forget(saved.id);
				return say(`Forgot "${saved.label}".`);
			}
			if (action !== "replay") return say("action is save, replay, list or forget.", true);
			const missing = saved.placeholders.filter((name) => !values?.[name]);
			if (missing.length) return say(`"${saved.label}" needs values for: ${missing.join(", ")}.`, true);
			const outcome = await replaySteps(saved, values ?? {}, tools(), from ?? 1);
			// A pause for a secret is part of the replay: it is noted when the replay ends.
			if (!outcome.ok && "paused" in outcome)
				return say(
					`Replaying "${saved.label}", ${outcome.ran} ${outcome.ran === 1 ? "step" : "steps"} ran. Step ${outcome.step} types a secret, which saved steps never keep: fill ref ${outcome.ref} yourself with browser_act (vaultItem and field; list_secrets shows the logins), then replay "${saved.label}" with from: ${outcome.step + 1}.\n\nThe page now:\n${outcome.page}`,
				);
			await store.replayed(
				saved.id,
				outcome.ok ? { ok: true } : { ok: false, step: outcome.step, reason: outcome.reason.slice(0, 200) },
				Date.now(),
			);
			if (outcome.ok)
				return say(
					`Replayed "${saved.label}"${(from ?? 1) > 1 ? ` from step ${from}` : ""}: ${(from ?? 1) > 1 ? "" : "all "}${outcome.ran} ${outcome.ran === 1 ? "step" : "steps"} ran.\n\nThe page now:\n${outcome.page}`,
				);
			if (outcome.waits)
				return {
					...outcome.waits,
					output: [
						{
							type: "text" as const,
							text: `Replaying "${saved.label}", ${outcome.ran} steps ran; the next waits for the owner.\n${textOf(outcome.waits)}`,
						},
					],
					control: END_TURN,
				};
			return say(
				`Replaying "${saved.label}" stopped at step ${outcome.step} of ${saved.steps.length}: ${outcome.reason} Carry on by hand from here${
					saved.steps.length > outcome.step
						? `; the steps left were:\n${saved.steps
								.slice(outcome.step - 1)
								.map((step, index) => `${outcome.step + index}. ${stepLine(step)}`)
								.join("\n")}`
						: "."
				}\n\nThe page now:\n${outcome.page || "(not read yet)"}`,
				true,
			);
		},
	}) as ToolRegistration;
}

/** A bot's saved recordings, newest first (none when unset or unreadable). */
export async function readSavedSteps(sql: Sql, botId: string): Promise<SavedSteps[]> {
	try {
		const list = JSON.parse((await meta(sql, botId, SAVED_STEPS_KEY)) || "[]") as unknown;
		return Array.isArray(list) ? (list as SavedSteps[]) : [];
	} catch {
		return [];
	}
}

/** Where they are kept: the bot's meta. */
const SAVED_STEPS_KEY = "saved_steps";

/** The store over the bot's meta, in transactions `run` opens in the account's scope. */
export function metaSavedSteps(
	run: <T>(work: (sql: Sql) => Promise<T>) => Promise<T>,
	accountId: string,
	botId: string,
): SavedStepsStore {
	const write = (sql: Sql, list: SavedSteps[]) =>
		setMeta(sql, accountId, botId, SAVED_STEPS_KEY, JSON.stringify(list.slice(0, SAVED_STEPS_MAX)));
	return {
		list: () => run((sql) => readSavedSteps(sql, botId)),
		save: (saved) =>
			run(async (sql) => {
				const list = await readSavedSteps(sql, botId);
				const same = list.find((item) => item.label.toLowerCase() === saved.label.toLowerCase());
				if (!same && list.length >= SAVED_STEPS_MAX)
					return { error: `You keep at most ${SAVED_STEPS_MAX} saved steps: forget one first.` };
				// Saved again under the same label: the new steps replace the old, keeping its id.
				const kept = same ? { ...saved, id: same.id } : saved;
				saved.id = kept.id;
				await write(sql, [kept, ...list.filter((item) => item !== same)]);
				return { replaced: same !== undefined };
			}),
		forget: (id) =>
			run(async (sql) => {
				const list = await readSavedSteps(sql, botId);
				const left = list.filter((item) => item.id !== id);
				if (left.length === list.length) return false;
				await write(sql, left);
				return true;
			}),
		replayed: (id, outcome, at) =>
			run(async (sql) => {
				const list = await readSavedSteps(sql, botId);
				await write(
					sql,
					list.map((item) =>
						item.id === id
							? { ...item, replays: item.replays + 1, lastReplayAt: at, ...(outcome ? { lastOutcome: outcome } : {}) }
							: item,
					),
				);
			}),
	};
}

/** The owner's view of a recording: its steps as lines. */
export function savedStepsEntity(saved: SavedSteps): SavedStepsView {
	return {
		id: saved.id,
		label: saved.label,
		...(saved.description ? { description: saved.description } : {}),
		...(saved.site ? { site: saved.site } : {}),
		steps: saved.steps.map(stepLine),
		placeholders: saved.placeholders,
		savedAt: saved.savedAt,
		replays: saved.replays,
		...(saved.lastReplayAt ? { lastReplayAt: saved.lastReplayAt } : {}),
		...(saved.lastOutcome ? { lastOutcome: saved.lastOutcome } : {}),
	};
}

/** The prompt's lines naming them, so the bot finds them by label; undefined when there are none. */
export function savedStepsText(list: readonly SavedSteps[]): string | undefined {
	if (list.length === 0) return undefined;
	return [
		"Browser tasks you saved as steps (replay one with saved_steps, found with tool_search, instead of doing it again by hand):",
		...list
			.slice(0, 30)
			.map(
				(saved) =>
					`- ${saved.label}${saved.site ? ` (${saved.site})` : ""}${saved.placeholders.length ? `; needs: ${saved.placeholders.join(", ")}` : ""}`,
			),
	].join("\n");
}
