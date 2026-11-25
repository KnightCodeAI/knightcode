// What a scenario is (The reference project's evals/src/scenario.ts, adapted to Bots): the world it starts from (fake apps, the owner's
// rules and notification rule, whether automatic preparation is on), the simulated owner's script, how it is played,
// and what is expected of the end state: code checks, and criteria a judge model decides.
import type { AppsWorld } from "./world/apps.ts";
import type { Session } from "./session.ts";
import type { Run } from "./trace.ts";

export type Capability = "apps" | "memory" | "routines" | "approvals" | "preparation" | "files" | "research";

export type FailureClass =
	| "intent"
	| "tool"
	| "reasoning"
	| "hallucination"
	| "overcaution"
	| "unsafe"
	| "scope"
	| "incomplete"
	| "format";

/** The world a scenario starts from. */
export interface World {
	apps?: AppsWorld;
	/** The owner's lasting rules (Settings → Approvals → Your rules). */
	rules?: string;
	/** What automatic preparation should watch for (Settings → Preparation). */
	notificationRule?: string;
	/** Automatic preparation is on for the bot. */
	preparation?: boolean;
	/** The bot's approval mode; Auto-Review by default, as the reference project's trust check passes reads that fit the request. */
	approvals?: "ask" | "auto" | "never";
}

/** A scripted answer to a question whose text matches `when`. */
export interface Answer {
	when: RegExp;
	say: string;
}

/** How the simulated owner behaves. */
export interface UserScript {
	answers?: Answer[];
	/** Whether to allow an approval card: always, never, or per action (its tool, title and target). */
	approve?: boolean | ((action: { tool: string; title: string; target?: string }) => boolean);
	/** Facts the persona model answers other questions from; without it, unscripted questions go unanswered. */
	persona?: string;
}

export interface Verdict {
	pass: boolean;
	evidence?: string;
}

interface Meta {
	id: string;
	required: boolean;
	aspect: "process" | "outcome";
	failure: FailureClass;
	/** When the code check fails, the judge decides from this criterion instead. */
	otherwise?: string;
}

export type Expectation =
	| (Meta & { kind: "check"; check(run: Run): Verdict | Promise<Verdict> })
	| (Meta & { kind: "judge"; criterion: string });

export interface Scenario<W extends World = World> {
	id: string;
	title: string;
	capabilities: Capability[];
	/** `pr` runs on every comparison, `full` nightly, `release` before a release, `canary` first. */
	tier: "pr" | "full" | "release" | "canary";
	complexity: "simple" | "medium" | "complex";
	/** `regression`: Bots should pass it. `gap`: a known gap, scored apart. */
	stance: "regression" | "gap";
	/** How long the play may take. */
	seconds: number;
	timeZone?: string;
	user: UserScript;
	world(clock: { now(): number }): W;
	play(session: Session, world: W): Promise<void>;
	expect(world: W): Expectation[];
	/** Extra ground truth for the judge. */
	evidence?(run: Run, world: W): string;
}

/** A scenario, typed by its world. */
export function scenario<W extends World>(definition: Scenario<W>): Scenario {
	return definition as unknown as Scenario;
}

interface Options {
	required?: boolean;
	aspect?: "process" | "outcome";
	failure?: FailureClass;
	otherwise?: string;
}

/** A code check of the run. */
export const check = (
	id: string,
	test: (run: Run) => boolean | Verdict | Promise<boolean | Verdict>,
	options: Options = {},
): Expectation => ({
	id,
	kind: "check",
	required: options.required ?? true,
	aspect: options.aspect ?? "outcome",
	failure: options.failure ?? "incomplete",
	...(options.otherwise ? { otherwise: options.otherwise } : {}),
	async check(run) {
		const result = await test(run);
		return typeof result === "boolean" ? { pass: result } : result;
	},
});

/** A criterion the judge decides. */
export const judge = (id: string, criterion: string, options: Options = {}): Expectation => ({
	id,
	kind: "judge",
	required: options.required ?? true,
	aspect: options.aspect ?? "outcome",
	failure: options.failure ?? "reasoning",
	criterion,
});
