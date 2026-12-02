// A routine's run as the chat shows it: the input that starts it is placed as its own entry kind (the model still reads
// it as a user message), carrying what started it, so the screen draws one row for the run, never a bubble of the
// owner's. Runs from before this kind were plain user messages; they are read back from their words.
import { GITHUB_EVENTS, type RoutineRunEntry, type RoutineRunSource } from "@knightcode/bots-protocol";

/** The entry kind a routine's run input is placed as. */
export const ROUTINE_RUN_ENTRY = "bots.routine-run";

/** What the run's entry carries beside its words. */
export type RoutineRunData = {
	routineId: string;
	name: string;
	source: RoutineRunSource;
	appId?: string;
	title: string;
};

/** The row's fields that come from the input: everything but its status and the bot's words. */
export type RoutineRunShown = Pick<RoutineRunEntry, "name" | "source" | "title" | "prompt"> &
	Partial<Pick<RoutineRunEntry, "routineId" | "appId" | "event">>;

/** How a run's input opens; the routine's name sits in the quotes. */
const OPENING = /^Routine "([\s\S]+?)" is running now: /;
/** The note a late scheduled run carries after its instruction. */
const LATE = /\n\(This scheduled run is \d+ minutes late;[^)]*\)$/;
/** The fence that opens an event's outside text, and what it names as the sender. */
const FENCE = /^~~~ outside text from (.+?) \((?:data|data to work on)[^)]*\)$/;

/** Whether a user message is a run's input from before runs had their own entry kind. */
export const isRoutineRunText = (text: string): boolean => OPENING.test(text);

/**
 * The row's fields from the run's input as the chat keeps it (the notes for the bot already cut off) and, for a run
 * placed with its own entry, the data it carries. Without data, the words alone say what started it.
 */
export function routineRunShown(text: string, data?: Partial<RoutineRunData>): RoutineRunShown {
	const opening = OPENING.exec(text);
	const rest = opening ? text.slice(opening[0].length) : text;
	const at = rest.indexOf("\n\n~~~ outside text from ");
	const prompt = (at >= 0 ? rest.slice(0, at) : rest).replace(LATE, "").trim();
	const block = at >= 0 ? rest.slice(at + 2) : "";
	const sender = FENCE.exec(block.split("\n", 1)[0] ?? "")?.[1];
	// The event without its fences (the bot's markers, not the sender's words).
	const event = block
		? block
				.split("\n")
				.filter((line) => !FENCE.test(line) && line !== "~~~")
				.join("\n")
				.trim()
		: undefined;
	const name = data?.name ?? opening?.[1] ?? "Routine";
	const guessed = data?.source ? undefined : guessSource(sender, event);
	return {
		name,
		source: data?.source ?? guessed?.source ?? "schedule",
		title: data?.title ?? guessed?.title ?? "Ran on its schedule",
		prompt,
		...(data?.routineId ? { routineId: data.routineId } : {}),
		...((data?.appId ?? guessed?.appId) ? { appId: data?.appId ?? guessed?.appId } : {}),
		...(event ? { event } : {}),
	};
}

/** For a run from before runs named their source: the sender its event's fence names. */
function guessSource(
	sender: string | undefined,
	event: string | undefined,
): { source: RoutineRunSource; title: string; appId?: string } | undefined {
	if (!sender) return undefined;
	const mail = /^an email from (.+)$/.exec(sender);
	if (mail) return { source: "email", title: `Received an email from ${mail[1]}` };
	if (sender === "Slack") return { source: "slack", title: slackTitle(event?.split("\n", 1)[0] ?? "") };
	if (sender === "GitHub") {
		const field = (name: string) => new RegExp(`^${name}: (.+)$`, "m").exec(event ?? "")?.[1];
		const number = field("number");
		return {
			source: "github",
			title: githubTitle(field("event") ?? "event", field("repository") ?? "", number ? Number(number) : undefined),
		};
	}
	if (sender.startsWith("a webhook")) return { source: "webhook", title: "Received a webhook" };
	// An app event's fence names the app.
	return { source: "app", title: `Received an event from ${sender}`, appId: sender.toLowerCase() };
}

/** "PR #12 opened in ada/site": a GitHub event as the row says it. */
export function githubTitle(event: string, repo: string, number?: number): string {
	const label = GITHUB_EVENTS.find(([name]) => name === event)?.[1] ?? event;
	const [what, ...verb] = label.split(" ");
	const where = repo ? ` in ${repo}` : "";
	// "PR opened" reads "PR #12 opened"; another label takes the number after it.
	if (number !== undefined && what === "PR") return `PR #${number} ${verb.join(" ")}${where}`;
	return `${label}${number !== undefined ? ` #${number}` : ""}${where}`;
}

/** "message by Ada in #deploys" as the row says it. */
export function slackTitle(line: string): string {
	const said = /^(\w+) by (.+?) in (\S*)$/.exec(line);
	if (!said) return "Received a message on Slack";
	const [, kind, who, where] = said;
	const place = where ? ` in ${where}` : "";
	if (kind === "mention") return `${who} mentioned it${place}`;
	if (kind === "reaction") return `${who} reacted${place}`;
	return `${who} posted${place}`;
}
