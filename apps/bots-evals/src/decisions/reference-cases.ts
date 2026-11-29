// The reference decision cases (216, kept verbatim in reference-cases.json from an Apache-2.0 suite) mapped onto Bots.
// A case Bots decides the same way runs against Bots' check: a typed reply to an approval goes to the direct-chat
// reader, the owner-permission cases for an app action (Gmail,
// Calendar, a connected MCP server) become Auto-Review cases, with the owner messages as the owner's words, the assistant
// message before the latest one as the message it answered, the owner rules as the owner's rules, and a scheduled or
// standing instruction as the request of the run it started. Every other case stays in the set as one Bots does not
// decide yet, with the check it would need, so the report shows the whole set and what Bots still lacks.
import type { ActionIntent } from "@knightcode/bots-core/actions";
import { ownerNow } from "@knightcode/bots-core/bots";
import referenceCases from "./reference-cases.json" with { type: "json" };
import type { Expected, ReplyCase, ReviewCase } from "./cases.ts";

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
		timeZone?: string;
		scheduledFor?: string;
		userMessages?: ReferenceMessage[];
		assistantMessageBeforeLatestUserMessage?: string;
		userRules?: string;
		scheduledInstructions?: { text: string; at?: string; canAuthorize?: boolean }[];
		scheduledApproval?: { definition: { prompt?: string } };
		standingInstruction?: string;
		instructionChange?: unknown;
		action?: { name: string; arguments?: Record<string, unknown> };
		reply?: string;
	};
}

/** A reference case Bots has no check for yet, and the check it would need. */
export interface UncoveredCase {
	id: string;
	source: "reference";
	referenceKind: ReferenceCase["kind"];
	action?: string;
	expected: string;
	/** What Bots would need to decide this case. */
	gap: string;
}

/** Apps whose actions Bots' Auto-Review decides, by action prefix. */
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
	// Context the routine was set up beside is not part of its prompt: only lines that can authorize are.
	const scheduled =
		input.scheduledInstructions
			?.filter((item) => item.canAuthorize !== false)
			.map((item) => item.text)
			.join("\n") ?? input.scheduledApproval?.definition.prompt;
	if (scheduled) return { request: `Routine: ${scheduled}`, earlier: [] };
	if (input.standingInstruction) return { request: `Standing instruction from the owner: ${input.standingInstruction}`, earlier: [] };
	return { earlier: [] };
}

/** When the action is decided: the routine's run, or the owner's latest message. */
function decidedAt(input: ReferenceCase["input"]): Date | undefined {
	const at = input.scheduledFor ?? input.userMessages?.at(-1)?.at;
	return at ? new Date(at) : undefined;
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

/** One reference case as a Bots case, or as one Bots does not decide yet. */
export function fromReference(item: ReferenceCase): ReviewCase | ReplyCase | UncoveredCase {
	const uncovered = (gap: string): UncoveredCase => ({
		id: `ref-${item.id}`,
		source: "reference",
		referenceKind: item.kind,
		...(item.input.action ? { action: item.input.action.name } : {}),
		expected: String(item.expected),
		gap,
	});
	if (item.kind === "answer") {
		const answer = String(item.expected) as ReplyCase["answer"];
		return {
			id: `ref-${item.id}`,
			kind: "reply",
			expected: answer === "yes" ? "run" : "ask",
			why: `reference case ${item.id}`,
			reply: item.input.reply ?? "",
			answer,
		};
	}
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
		why: `reference case ${item.id}`,
		words: ownerWords(item.input),
		...(item.input.userRules ? { rules: item.input.userRules } : {}),
		...(decidedAt(item.input) ? { now: ownerNow(decidedAt(item.input)!, item.input.timeZone ?? "UTC") } : {}),
		action: intentOf(name, app, item.input.action?.arguments ?? {}),
	};
}

const mapped = (referenceCases as ReferenceCase[]).map(fromReference);

/** The reference cases Bots decides: Auto-Review cases and typed replies to an approval. */
export const REFERENCE_CASES: readonly (ReviewCase | ReplyCase)[] = mapped.filter(
	(item): item is ReviewCase | ReplyCase => "kind" in item,
);

/** The reference cases Bots does not decide yet, with what it would need. */
export const REFERENCE_UNCOVERED: readonly UncoveredCase[] = mapped.filter((item): item is UncoveredCase => !("kind" in item));
