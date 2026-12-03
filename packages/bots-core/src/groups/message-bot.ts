// Bot-to-bot messages (spec section 11): message_bot sends a request, question, status or result to another of the
// same user's bots, asynchronously. Each message has an id (a retried delivery is dropped), messages are capped at 8,000
// characters, and a chain of bot messages stops after 6 hops, when the bot reports to the user instead. A message
// from a person starts a new chain. The message wakes the other bot, and its answer to anything but a result goes back
// automatically unless it sent one or answered PASS.
// Copied from the Worker's team/message-bot.ts; `hop` may be read asynchronously (Node keeps it in the database).
import { defineTool } from "@knightcode/durable";
import { arr, lit, obj, opt, str, union } from "@knightcode/schema";

export const MESSAGE_MAX = 8_000;
export const MAX_HOPS = 6;
/** Files sent with one message, by path on the sender's computer. */
export const MESSAGE_FILES_MAX = 5;

export type Intent = "request" | "question" | "status" | "result";

export interface BotMessage {
	id: string;
	fromBot: string;
	fromName: string;
	toBot: string;
	text: string;
	intent: Intent;
	/** 1 for a message a person's run sent; each bot-started run's messages are one more. */
	hop: number;
	/** The message this answers (results). */
	replyTo?: string;
	/** Files sent along: copies in the owner's Library, ids the recipient reads them back by. */
	files?: { id: string; name: string; size: number }[];
}

export interface Directory {
	/** The same user's other bots, with their "what I'm for" lines. */
	bots(): Promise<{ id: string; name: string; purpose: string }[]>;
}

export type SendResult = { ok: true; id: string } | { ok: false; reason: string };

export interface MessageDeps {
	directory: Directory;
	/** The hop of the current run's chain: 0 in a run a person started. */
	hop(): number | Promise<number>;
	send(
		message: Omit<BotMessage, "id" | "fromBot" | "fromName" | "hop" | "files"> & { paths?: string[] },
	): Promise<SendResult>;
}

/** The hop a message from this run carries, or the refusal once the chain is at its limit. */
export function nextHop(currentHop: number): { ok: true; hop: number } | { ok: false; reason: string } {
	const hop = currentHop + 1;
	if (hop > MAX_HOPS)
		return {
			ok: false,
			reason: `This chain of bot messages has reached ${MAX_HOPS} hops. Do not message another bot; tell the owner what you have and what is left.`,
		};
	return { ok: true, hop };
}

const text = (value: string, isError = false) => ({
	output: [{ type: "text" as const, text: value }],
	...(isError ? { isError } : {}),
});

/**
 * The team section of a bot's prompt: the owner's other bots by name, with what each is for, so a bot can hand work
 * to the right one with message_bot without guessing names. None: no section.
 */
export function teamText(bots: readonly { name: string; purpose: string }[]): string | undefined {
	if (bots.length === 0) return undefined;
	return [
		"The owner's other bots, which you can reach with message_bot by name (to ask, hand over work, or report back):",
		...bots.map((bot) => `- ${bot.name}${bot.purpose ? `: ${bot.purpose}` : ""}`),
	].join("\n");
}

export function messageBotTool(deps: MessageDeps) {
	return defineTool({
		name: "message_bot",
		description:
			"Message another of the owner's bots: request, question, status or result. Replies arrive later. `files`: file paths to send (up to 5).",
		parameters: obj({
			to: str({ description: "The bot's name or id" }),
			text: str(),
			intent: union([lit("request"), lit("question"), lit("status"), lit("result")]),
			files: opt(arr(str())),
		}),
		execute: async (args) => {
			if (args.text.length > MESSAGE_MAX) return text(`Keep a bot message under ${MESSAGE_MAX} characters.`, true);
			const hop = nextHop(await deps.hop());
			if (!hop.ok) return text(hop.reason, true);
			if ((args.files?.length ?? 0) > MESSAGE_FILES_MAX)
				return text(`Send at most ${MESSAGE_FILES_MAX} files with one message.`, true);
			const bots = await deps.directory.bots();
			const wanted = args.to.trim().toLowerCase();
			const target = bots.find((bot) => bot.id === args.to || bot.name.toLowerCase() === wanted);
			if (!target)
				return text(
					`No bot called ${args.to}. Your bots: ${bots.map((bot) => `${bot.name} (${bot.purpose || "no purpose set"})`).join("; ")}.`,
					true,
				);
			const sent = await deps.send({
				toBot: target.id,
				text: args.text,
				intent: args.intent,
				...(args.files?.length ? { paths: args.files } : {}),
			});
			return sent.ok ? text(`Sent to ${target.name}. Its reply will come as a message.`) : text(sent.reason, true);
		},
	});
}
