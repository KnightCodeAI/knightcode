// Cards that wait for the owner (spec section 20): ask_owner, a question with choices to tap, and request_takeover, a
// request to take control of the bot's computer screen. Each card and its inbox item are written in one transaction;
// the owner's answer, from the chat or the inbox, becomes a note the bot goes on with. Copied from the Worker's
// BotObject (#askOwner, #cardTools, answerOwnerCard's card half); its edges changed to `Database` in the account's scope.
import type { Card } from "@knightcode/bots-protocol";
import type { Database } from "@knightcode/bots-ports";
import { defineTool, type ToolRegistration } from "@knightcode/durable";
import { arr, bool, obj, opt, str } from "@knightcode/schema";
import { addCard } from "../threads/host-entries.ts";
import { ASKED_OWNER } from "../threads/model-reply.ts";
import { Inbox } from "./inbox.ts";

/** What the owner cards write to, and what follows a card they show. */
export interface OwnerCardsContext {
	database: Database;
	accountId: string;
	botId: string;
	/**
	 * A card now waits for the owner: the chat shows it, their devices and waiting chat apps hear of it. `typed`: a question
	 * can also be answered by replying in the chat.
	 */
	waiting(title: string, typed: boolean): Promise<void>;
	/** A takeover was requested: the computer is kept awake while the owner comes to it. */
	takeoverRequested(entryId: string): Promise<void>;
}

/** ask_owner and request_takeover for one bot. */
export function ownerCardTools(context: OwnerCardsContext): ToolRegistration[] {
	const asked = { output: [{ type: "text" as const, text: ASKED_OWNER }] };
	return [
		defineTool({
			name: "ask_owner",
			description:
				"Ask the owner one short question as a card with up to 6 choices to tap (they can also type their own answer unless allowOther is false). Use it when you need their decision to go on; end your turn after asking. `content`: the draft or list they decide on (Markdown).",
			parameters: obj({ question: str(), choices: arr(str()), allowOther: opt(bool()), content: opt(str()) }),
			execute: async (args) => {
				await askOwner(context, args);
				return asked;
			},
		}) as ToolRegistration,
		defineTool({
			name: "request_takeover",
			description:
				"Ask the owner to take control of your computer's screen for something only they can do (a sign-in you do not have, a CAPTCHA, a code sent to their phone). `reason` says what they should do, in one sentence. End your turn after asking; you hear when they are done or skip it.",
			parameters: obj({ reason: str() }),
			execute: async (args) => {
				const title = args.reason.slice(0, 200);
				const entryId = await cardWithItem(
					context,
					{ type: "takeover", reason: title, state: "requested" },
					"takeover",
					title,
				);
				await context.takeoverRequested(entryId);
				await context.waiting(title, false);
				return asked;
			},
		}) as ToolRegistration,
	];
}

async function askOwner(
	context: OwnerCardsContext,
	args: { question: string; choices: string[]; allowOther?: boolean; content?: string },
): Promise<void> {
	const question = args.question.slice(0, 300);
	await cardWithItem(
		context,
		{
			type: "question",
			question,
			choices: args.choices.slice(0, 6).map((choice) => choice.slice(0, 80)),
			allowOther: args.allowOther ?? true,
			...(args.content?.trim() ? { content: args.content.trim().slice(0, 4000) } : {}),
		},
		"question",
		args.question.slice(0, 200),
	);
	await context.waiting(question, true);
}

async function cardWithItem(
	context: OwnerCardsContext,
	card: Card,
	kind: "question" | "takeover",
	title: string,
): Promise<string> {
	const { database, accountId, botId } = context;
	return database.account(accountId, async (sql) => {
		const entry = await addCard(sql, accountId, botId, card);
		await new Inbox(sql, accountId).add({ kind, botId, title, entryId: entry.id });
		return entry.id;
	});
}

/**
 * The owner's answer to a question or a takeover request: the card after it and the note the bot hears, or undefined
 * when the card takes no such answer (answered already, or not one of these). A takeover takes "done" or "skip".
 */
export function ownerCardAnswer(card: Card, value: string): { card: Card; note: string } | undefined {
	const answer = value.trim().slice(0, 500);
	if (card.type === "question" && card.answer === undefined && answer)
		return { card: { ...card, answer }, note: `The owner answered your question "${card.question}": ${answer}` };
	if (card.type !== "takeover" || (card.state !== "requested" && card.state !== "active")) return undefined;
	if (answer === "done")
		return {
			card: { ...card, state: "released" },
			note: `The owner finished with your screen ("${card.reason}") and handed control back. Look at the screen again and go on.`,
		};
	if (answer === "skip")
		return {
			card: { ...card, state: "skipped" },
			note: `The owner skipped taking control ("${card.reason}"). Go on without it, or tell them what you could not do.`,
		};
	return undefined;
}
