// Cards that wait for the owner, from any process (spec section 20): ask_owner and request_takeover's edges (the chat
// shows the card, the owner's devices and waiting chat apps hear of it, a takeover keeps the computer awake) and the
// owner's answer from either socket (or a typed reply to an open question), which clears the inbox item, lets the
// computer go and tells the bot. Copied from the Worker's BotObject (#cardTools, #waitForOwner, #holdForTakeover,
// #releaseTakeover, answerOwnerCard); the hold renewed on the object's alarm became one hold that lasts as long as the
// request does.
import { meta, setMeta } from "@knightcode/bots-core/bots";
import { answeredCard, answerNote, ownerCardTools } from "@knightcode/bots-core/inbox";
import { cardAnswerNote, hostEntries, patchCard } from "@knightcode/bots-core/threads";
import type { Card } from "@knightcode/bots-protocol";
import type { Database } from "@knightcode/bots-ports";
import type { ToolRegistration } from "@knightcode/durable";
import { type BotActionsConfig, cardsChanged } from "./actions.ts";
import { botComputerName } from "./bot-computer.ts";
import { tellWaitingChats } from "./channels.ts";
import { acquireComputer, type BotComputersConfig, handBackControl, releaseHold } from "./computers.ts";
import { type BotInboxConfig, needsYouChanged, notifyOwner, resolveInboxItem } from "./inbox.ts";

/** How long a takeover request keeps the computer awake for the owner to come to it. */
const TAKEOVER_HOLD_MS = 30 * 60_000;

/** ask_owner and request_takeover for one bot; a takeover holds its computer when it has one. */
export function ownerCards(
	actions: BotActionsConfig,
	computers: BotComputersConfig | undefined,
	accountId: string,
	botId: string,
): ToolRegistration[] {
	const { database } = actions;
	return ownerCardTools({
		database,
		accountId,
		botId,
		waiting: (title, typed) => ownerWaits(actions, accountId, botId, title, typed),
		takeoverRequested: async () => {
			if (computers)
				await holdForTakeover(computers, database, accountId, botId).catch((error: unknown) =>
					console.error(`bot ${botId}: takeover hold`, error),
				);
		},
	});
}

/**
 * A card now waits for the owner: the chat shows it, their devices and a chat app waiting on the bot (which cannot show
 * the card) hear of it. `typed`: the card can also be answered by replying in the chat.
 */
export async function ownerWaits(
	actions: BotActionsConfig,
	accountId: string,
	botId: string,
	title: string,
	typed: boolean,
): Promise<void> {
	await needsYouChanged(actions, accountId, [botId]);
	await cardsChanged(actions.pool, botId);
	await notifyOwner(actions, accountId, botId, "input", title);
	if (actions.channels) await tellWaitingChats(actions.database, actions.channels, accountId, botId, title, typed);
}

/** Keeps the bot's computer awake while a takeover request waits (replacing an earlier request's hold). */
async function holdForTakeover(
	computers: BotComputersConfig,
	database: Database,
	accountId: string,
	botId: string,
): Promise<void> {
	await releaseTakeover(computers, database, accountId, botId);
	const computer = await botComputerName(database, accountId, botId);
	const held = await acquireComputer(computers, computer, botId, "run", TAKEOVER_HOLD_MS);
	if (!("holdId" in held)) return;
	await database.account(accountId, (sql) =>
		setMeta(sql, accountId, botId, "takeover_hold", JSON.stringify({ computer, holdId: held.holdId })),
	);
}

/** Lets go of the computer a takeover request held, if any. */
export async function releaseTakeover(
	computers: BotComputersConfig,
	database: Database,
	accountId: string,
	botId: string,
): Promise<void> {
	const raw = await database.account(accountId, async (sql) => {
		const value = await meta(sql, botId, "takeover_hold");
		if (value) await setMeta(sql, accountId, botId, "takeover_hold", "");
		return value;
	});
	if (!raw) return;
	const { computer, holdId } = JSON.parse(raw) as { computer: string; holdId: string };
	await releaseHold(computers, computer, holdId).catch(() => undefined);
}

/** What answering an owner card runs on. */
export interface OwnerAnswerConfig {
	database: Database;
	inbox: BotInboxConfig;
	computers?: BotComputersConfig;
	/** The note the bot goes on with, as a follow-up input after a card. */
	tellBot(accountId: string, botId: string, note: string, requestId: string): Promise<void>;
}

/** The owner answers a question card or a takeover request of `botId`; the bot goes on with the answer. */
export async function answerOwnerCard(
	config: OwnerAnswerConfig,
	accountId: string,
	botId: string,
	entryId: string,
	value: string,
): Promise<void> {
	// Decided under the card's row lock, so a second answer from another device finds it answered.
	const answered = await config.database.account(accountId, (sql) =>
		patchCard(sql, botId, entryId, (card) => answeredCard(card, value)),
	);
	if (!answered) return;
	if (answered.type === "takeover" && config.computers) {
		await releaseTakeover(config.computers, config.database, accountId, botId);
		// Answered from the chat card too, not only the full view's "I'm done": the bot gets its screen back.
		await handBackControl(config.computers, await botComputerName(config.database, accountId, botId), botId);
	}
	await resolveInboxItem(config.inbox, accountId, { entryId });
	await cardsChanged(config.inbox.pool, botId);
	await config.tellBot(accountId, botId, cardAnswerNote(answerNote(answered)), `card:${crypto.randomUUID()}`);
}

/** The owner typed a reply: it answers the bot's open questions, whose cards show it and leave the inbox. */
export async function answerOpenQuestions(
	config: OwnerAnswerConfig,
	accountId: string,
	botId: string,
	text: string,
): Promise<void> {
	const answer = (card: Card) => (card.type === "question" ? answeredCard(card, text) : undefined);
	const answered = await config.database.account(accountId, async (sql) => {
		const ids: string[] = [];
		for (const entry of await hostEntries(sql, botId))
			if (entry.kind === "card" && answer(entry.card) && (await patchCard(sql, botId, entry.id, answer)))
				ids.push(entry.id);
		return ids;
	});
	for (const entryId of answered) await resolveInboxItem(config.inbox, accountId, { entryId });
	if (answered.length > 0) await cardsChanged(config.inbox.pool, botId);
}
