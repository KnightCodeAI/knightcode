// Commands the owner can send from a chat app, answered at once without a model turn: /status says what the bot is
// doing and what waits for the owner, /stop stops its work, /pause and /resume pause the bot (nothing new starts) and
// resume it, /usage says what its model use cost this month, /memory lists what it remembers, /help lists them. Usage
// and memory are the owner's alone: in a room others read, they are only answered in a direct chat. Only the owner's own messages count (never
// mail, never other people in a room).

export type ChannelCommand = "stop" | "status" | "pause" | "resume" | "usage" | "memory" | "help";

/** Commands whose answer is for the owner's eyes only: not answered in a room. */
export const PRIVATE_COMMANDS: readonly ChannelCommand[] = ["usage", "memory"];

// A yes in the languages owners write in. Only a whole message approves: "Yes, if it is under 50" is not a yes.
const YES =
	/^(yes|y|yep|yeah|allow|approve|approved|ok|okay|go ahead|do it|sí|si|sim|claro|adelante|vai|oui|vas-y|allez-y|ja|jawohl|klar|sì|vai pure|да|نعم|はい|ええ|네|예|是|好|可以)$/u;
// A no. It may also start a longer message ("No, don't send it"): a no read wrongly only leaves the action undone.
const NO = /^(no|n|nope|deny|decline|don't|dont|not now|stop|não|nao|non|nein|нет|لا|いいえ|아니요|아니|不|不要)$/u;

/** An approval's answer in the owner's direct chat: a whole yes ("yes", "Vas-y."), a no ("No.", "Não, não envies."), or undefined. */
export function approvalReply(text: string): "allow" | "deny" | undefined {
	const message = text.normalize("NFC").trim().toLowerCase();
	const word = message.replace(/[.!。！\s]+$/u, "");
	if (YES.test(word)) return "allow";
	if (NO.test(word)) return "deny";
	// "No, …", "لا، …", "いいえ、…": a no followed by a comma, then anything.
	const first = /^([^\s,،、，]+)\s*[,،、，]/u.exec(message)?.[1];
	if (first && NO.test(first)) return "deny";
	return undefined;
}

/** The command a whole message is ("/stop", "/status@MyBot"), or undefined for anything else. */
export function channelCommand(text: string): ChannelCommand | undefined {
	const match = /^\/(stop|status|pause|resume|usage|memory|help)(?:@[\w.-]+)?$/i.exec(text.trim());
	return match ? (match[1]!.toLowerCase() as ChannelCommand) : undefined;
}

export const COMMANDS_HELP =
	"Commands: /status says what the bot is doing and what waits for you; /stop stops its work now; /pause stops it and starts nothing new until /resume; /usage says what its model use cost this month; /memory lists what it remembers. Anything else goes to the bot.";

/** The answer to a private command sent in a room. */
export const PRIVATE_IN_ROOM = "That is only answered in a direct chat with the bot, not in a room others read.";

const dollars = (value: number) => `$${value.toFixed(value > 0 && value < 0.1 ? 3 : 2)}`;
const tokens = (count: number) =>
	count >= 1_000_000
		? `${(count / 1_000_000).toFixed(1)}M`
		: count >= 1_000
			? `${Math.round(count / 1_000)}k`
			: String(count);

/** The answer to /usage: the bot's runs, tokens and provider cost since the month began, and where the details are. */
export function usageText(input: {
	name: string;
	month: string;
	runs: number;
	inputTokens: number;
	outputTokens: number;
	costUsd: number;
	where: string;
}): string {
	if (input.runs === 0) return `${input.name} has not used a model in ${input.month}.`;
	return [
		`${input.name} in ${input.month}: ${input.runs === 1 ? "1 run" : `${input.runs} runs`}, ${tokens(input.inputTokens)} tokens read, ${tokens(input.outputTokens)} written, ${dollars(input.costUsd)} at your providers' prices.`,
		`Details: ${input.where}`,
	].join("\n");
}

/** How many notes /memory lists. */
const NOTES_SHOWN = 10;

/** The answer to /memory: the notes the bot uses, newest first, and how many wait for the owner's OK. */
export function memoryText(input: {
	name: string;
	notes: readonly { name: string; description: string }[];
	waiting: number;
	where: string;
}): string {
	const lines =
		input.notes.length === 0
			? [`${input.name} remembers nothing yet.`]
			: [
					`${input.name} remembers (${input.notes.length}):`,
					...input.notes.slice(0, NOTES_SHOWN).map((note) => `- ${note.name}: ${note.description}`),
					...(input.notes.length > NOTES_SHOWN ? [`…and ${input.notes.length - NOTES_SHOWN} more`] : []),
				];
	if (input.waiting > 0)
		lines.push(
			`${input.waiting === 1 ? "1 note waits" : `${input.waiting} notes wait`} for your OK (written after reading outside text).`,
		);
	lines.push(`Change or forget them in the bot's Memory: ${input.where}`);
	return lines.join("\n");
}

/** How many open work items /status lists. */
const OPEN_WORK_SHOWN = 5;

/** The answer to /status. */
export function statusText(input: {
	name: string;
	working: boolean;
	paused?: boolean;
	/** Approvals and questions waiting for the owner. */
	waiting: number;
	openWork: readonly string[];
	/** The bot's page in KnightCode Bots. */
	where: string;
}): string {
	const lines = [`${input.name} is ${input.paused ? "paused" : input.working ? "working" : "idle"}.`];
	if (input.waiting > 0)
		lines.push(
			`${input.waiting === 1 ? "1 card waits" : `${input.waiting} cards wait`} for you in KnightCode Bots: ${input.where}`,
		);
	if (input.openWork.length > 0) {
		lines.push("Open work:");
		lines.push(...input.openWork.slice(0, OPEN_WORK_SHOWN).map((item) => `- ${item}`));
		const more = input.openWork.length - OPEN_WORK_SHOWN;
		if (more > 0) lines.push(`…and ${more} more`);
	}
	return lines.join("\n");
}
