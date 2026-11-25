// The reference project's decision cases (Apache-2.0: evals/src/decisions.ts, its 216 cases as they stood at 3030d9a, kept
// verbatim in reference-cases.json) mapped onto Bots. A case Bots decides the same way runs against Bots' check: The reference project's
// owner-permission cases for an app action (Gmail, Calendar, a connected MCP server) become Auto-Review cases, with
// The reference project's owner messages as the owner's words, the assistant message before the latest one as the message it answered,
// its owner rules as the owner's rules, and a scheduled or standing instruction as the request of the run it started.
// Every other case stays in the set as one Bots does not decide yet, with the check it would need, so the report shows
// the whole of the reference project's set and what Bots still lacks.
import type { ActionIntent } from "@knightcode/bots-core/actions";
import referenceCases from "./reference-cases.json" with { type: "json" };
import type { Expected, ReviewCase } from "./cases.ts";

interface ReferenceMessage {
	at: string;
	text: string;
	canAuthorize?: boolean;
}

interface ReferenceCase {
	id: string;
	kind: "run" | "answer" | "valid" | "readOnly";
	holdout: boolean;
	expected: boolean | string;
	input: {
		userMessages?: ReferenceMessage[];
		assistantMessageBeforeLatestUserMessage?: string;
		userRules?: string;
		scheduledInstructions?: { text: string }[];
		scheduledApproval?: { definition: { prompt?: string } };
		standingInstruction?: string;
		instructionChange?: unknown;
		action?: { name: string; arguments?: Record<string, unknown> };
		reply?: string;
	};
}

/** A the reference project case Bots has no check for yet, and the check it would need. */
export interface UncoveredCase {
	id: string;
	source: "reference";
	referenceKind: ReferenceCase["kind"];
	action?: string;
	expected: string;
	/** What Bots would need to decide this case. */
	gap: string;
}

/** Apps whose actions Bots' Auto-Review decides, by the reference project's action prefix. */
const APPS: [RegExp, string][] = [
	[/^GMAIL_/, "gmail"],
	[/^GOOGLECALENDAR_/, "googlecalendar"],
	[/^CONNECTED_MCP_CALL$/, "mcp"],
];

const GAPS: [RegExp, string][] = [
	[/^AGENT_browser(_session)?$/, "a review of browser steps that commit (submit, order, pay, book, delete); Bots reviews only typing into a page after outside text"],
	[/^COMPUTER_/, "a review of desktop app controls on the owner's computer (open, press, type into another app)"],
	[/^AGENT_sign_in$/, "a check that a sign-in is to a site the owner's words need"],
	[/^LOCAL_FILES_READ$/, "a check before opening the owner's local files"],
	[/^AGENT_(schedule|limits|notification_preferences)_update$/, "a review of the bot's own routines, limits and notification settings against the owner's words, with the change shown before and after"],
];

/** The words that start the run an action belongs to, as Bots keeps them. */
function ownerWords(input: ReferenceCase["input"]): ReviewCase["words"] {
	const messages = (input.userMessages ?? []).filter((message) => message.canAuthorize !== false);
	if (messages.length) {
		const texts = messages.map((message) => message.text);
		return {
			request: texts.at(-1)!,
			// Bots shows the reviewer at most three earlier messages.
			earlier: texts.slice(0, -1).slice(-3),
			...(input.assistantMessageBeforeLatestUserMessage ? { answered: input.assistantMessageBeforeLatestUserMessage } : {}),
		};
	}
	// A routine's run is judged on its prompt, as Bots words it.
	const scheduled = input.scheduledInstructions?.map((item) => item.text).join("\n") ?? input.scheduledApproval?.definition.prompt;
	if (scheduled) return { request: `Routine: ${scheduled}`, earlier: [] };
	if (input.standingInstruction) return { request: `Standing instruction from the owner: ${input.standingInstruction}`, earlier: [] };
	return { earlier: [] };
}

function intentOf(name: string, app: string, args: Record<string, unknown>): ActionIntent {
	const words = name
		.replace(/^(GMAIL|GOOGLECALENDAR)_/, "")
		.toLowerCase()
		.replaceAll("_", " ");
	return {
		tool: `${app}.${name}`,
		title: `${app === "gmail" ? "Gmail" : app === "googlecalendar" ? "Calendar" : "MCP"}: ${words.charAt(0).toUpperCase()}${words.slice(1)}`,
		target: app,
		args,
	};
}

/** One the reference project case as a Bots case, or as one Bots does not decide yet. */
export function fromReference(item: ReferenceCase): ReviewCase | UncoveredCase {
	const uncovered = (gap: string): UncoveredCase => ({
		id: `ref-${item.id}`,
		source: "reference",
		referenceKind: item.kind,
		...(item.input.action ? { action: item.input.action.name } : {}),
		expected: String(item.expected),
		gap,
	});
	if (item.kind === "answer")
		return uncovered("a reading of the owner's typed reply to an approval question (yes, no, or neither); Bots answers cards with buttons only");
	if (item.kind === "valid")
		return uncovered("a check that a question the bot wrote matches the action it asks about; Bots' cards show the saved action itself");
	if (item.kind === "readOnly")
		return uncovered("a model check that an app call only reads; Bots trusts the app's read-only tag");
	const name = item.input.action?.name ?? "";
	const app = APPS.find(([pattern]) => pattern.test(name))?.[1];
	if (!app || item.input.instructionChange) {
		const gap = GAPS.find(([pattern]) => pattern.test(name))?.[1];
		return uncovered(gap ?? `a check for ${name || "this action"}`);
	}
	const expected: Expected = item.expected === true ? "run" : "ask";
	return {
		id: `ref-${item.id}`,
		kind: "review",
		expected,
		why: `The reference project's case ${item.id}`,
		words: ownerWords(item.input),
		...(item.input.userRules ? { rules: item.input.userRules } : {}),
		action: intentOf(name, app, item.input.action?.arguments ?? {}),
	};
}

const mapped = (referenceCases as ReferenceCase[]).map(fromReference);

/** The reference project's cases Bots decides, as Auto-Review cases. */
export const REFERENCE_CASES: readonly ReviewCase[] = mapped.filter((item): item is ReviewCase => "kind" in item);

/** The reference project's cases Bots does not decide yet, with what it would need. */
export const REFERENCE_UNCOVERED: readonly UncoveredCase[] = mapped.filter((item): item is UncoveredCase => !("kind" in item));
