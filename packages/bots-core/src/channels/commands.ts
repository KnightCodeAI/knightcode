// Commands the owner can send from a chat app, answered at once without a model turn: /status says what the bot is
// doing and what waits for the owner, /stop stops its work, /pause and /resume pause the bot (nothing new starts) and
// resume it, /help lists them. Only the owner's own messages count (never
// mail, never other people in a room).

export type ChannelCommand = "stop" | "status" | "pause" | "resume" | "help";

/** The command a whole message is ("/stop", "/status@MyBot"), or undefined for anything else. */
export function channelCommand(text: string): ChannelCommand | undefined {
	const match = /^\/(stop|status|pause|resume|help)(?:@[\w.-]+)?$/i.exec(text.trim());
	return match ? (match[1]!.toLowerCase() as ChannelCommand) : undefined;
}

export const COMMANDS_HELP =
	"Commands: /status says what the bot is doing and what waits for you; /stop stops its work now; /pause stops it and starts nothing new until /resume. Anything else goes to the bot.";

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
