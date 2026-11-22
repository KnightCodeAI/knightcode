// Messages between the owner's bots (spec section 11): message_bot sends a request, question, status or result to
// another of the owner's bots, which takes it as outside text in its own run; a delivery seen before is dropped, a bot of
// another account refuses it, and a chain stops after six hops. A request's or question's answer goes back as a result
// when the receiving bot's run settles, unless it sent one itself. Both chats show a "Messaged"/"Message from" row, and
// the sidebar says so. Copied from the Worker's BotObject (#sendBotMessage, receiveBotMessage, #noteBotMessage,
// #returnResults); their edges changed to the account's Postgres scope, the runner's inputs and the host's hooks.
import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import { markOutside } from "@knightcode/bots-core/approvals";
import { meta, noteActivity, SettingsStore, setMeta } from "@knightcode/bots-core/bots";
import { type BotMessage, MESSAGE_MAX, type SendResult } from "@knightcode/bots-core/groups";
import { addHostEntry, botMessageInput } from "@knightcode/bots-core/threads";
import { appendAccountEvent } from "@knightcode/bots-db";
import { previewLine } from "@knightcode/bots-protocol";
import type { Database } from "@knightcode/bots-ports";
import type pg from "pg";
import type { BotRunner, RunningBot } from "../runs/runner.ts";
import { type BotInput, wakeRun } from "../runs/wake.ts";
import { cardsChanged, RUN_KEY } from "./actions.ts";

const context = BACKGROUND_CONTEXT;

/** What messages between bots run on. */
export interface BotMessagesConfig {
	pool: pg.Pool;
	database: Database;
	runner(): BotRunner;
}

/** The chain hop of the bot's current run: 0 in a run a person started. */
export async function chainHop(database: Database, accountId: string, botId: string): Promise<number> {
	return Number((await database.account(accountId, (sql) => meta(sql, botId, "chain_hop"))) || 0);
}

/** The owner's other bots, with their "what I'm for" lines (message_bot's directory). */
export async function otherBots(
	database: Database,
	accountId: string,
	botId: string,
): Promise<{ id: string; name: string; purpose: string }[]> {
	return database.account(accountId, async (sql) => {
		const { rows } = await sql.query<{ id: string }>("SELECT id FROM bots WHERE id <> $1 ORDER BY created_at", [botId]);
		const bots = [];
		for (const { id } of rows) {
			const settings = await new SettingsStore(sql, accountId, id).read();
			bots.push({ id, name: settings.name, purpose: settings.purpose });
		}
		return bots;
	});
}

/** Sends a message from `fromBot` to another of the owner's bots, one hop further along the chain. */
export async function sendBotMessage(
	config: BotMessagesConfig,
	accountId: string,
	fromBot: string,
	message: { toBot: string; text: string; intent: BotMessage["intent"]; replyTo?: string; paths?: string[] },
): Promise<SendResult> {
	// Files go from the bot's computer: they arrive with the computers topic.
	if (message.paths?.length)
		return {
			ok: false,
			reason:
				"Nothing was sent: sending files needs your computer, which is not available yet. Send the message without files.",
		};
	const hop = (await chainHop(config.database, accountId, fromBot)) + 1;
	const fromName = await config.database.account(
		accountId,
		async (sql) => (await new SettingsStore(sql, accountId, fromBot).read()).name,
	);
	const full: BotMessage = {
		id: `msg_${crypto.randomUUID()}`,
		fromBot,
		fromName,
		toBot: message.toBot,
		text: message.text.slice(0, MESSAGE_MAX),
		intent: message.intent,
		hop,
		...(message.replyTo ? { replyTo: message.replyTo } : {}),
	};
	// A result to a bot that asked: the automatic result is no longer needed.
	if (message.intent === "result")
		await config.database.account(accountId, (sql) =>
			sql.query("UPDATE bot_requests SET result_sent = true WHERE bot_id = $1 AND from_bot = $2", [
				fromBot,
				message.toBot,
			]),
		);
	const delivered = await receiveBotMessage(config, accountId, full);
	if (delivered) await noteBotMessage(config, accountId, fromBot, "to", full);
	return delivered ? { ok: true, id: full.id } : { ok: false, reason: "That bot could not take the message." };
}

/**
 * A message from another of the owner's bots: outside text (section 13), dropped when its id was seen before, refused
 * for a bot that is not the account's. A request's or question's result goes back when this bot's run settles.
 */
export async function receiveBotMessage(
	config: BotMessagesConfig,
	accountId: string,
	message: BotMessage,
): Promise<boolean> {
	const requestId = `bot:${message.id}`;
	const fresh = await config.database.account(accountId, async (sql) => {
		// Row-level security: a bot of another account is none at all.
		const { rows: both } = await sql.query("SELECT id FROM bots WHERE id = $1 OR id = $2", [
			message.fromBot,
			message.toBot,
		]);
		if (both.length !== 2) return false;
		const { rows } = await sql.query(
			"INSERT INTO bot_messages_seen (account_id, bot_id, id, at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING id",
			[accountId, message.toBot, message.id, Date.now()],
		);
		if (rows.length === 0) return false;
		// The run it starts belongs to this chain, and another bot's words are outside text.
		await setMeta(sql, accountId, message.toBot, "chain_hop", String(message.hop));
		await markOutside(sql, accountId, message.toBot, RUN_KEY, "bot");
		if (message.intent === "request" || message.intent === "question")
			await sql.query(
				"INSERT INTO bot_requests (account_id, bot_id, request_id, from_bot, message_id, hop) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING",
				[accountId, message.toBot, requestId, message.fromBot, message.id, message.hop],
			);
		return true;
	});
	if (!fresh) return false;
	await noteBotMessage(config, accountId, message.toBot, "from", message);
	await wakeRun(config.pool, config.runner(), accountId, message.toBot, {
		requestId,
		content: botMessageInput(message.fromName, message.intent, message.text),
		whenBusy: "followUp",
	});
	return true;
}

/** The runner's hook for each admitted input: a request from a bot now has the submission its result waits for. */
export async function botRequestAdmitted(
	database: Database,
	bot: RunningBot,
	input: BotInput,
	submissionId: string,
): Promise<void> {
	if (!input.requestId.startsWith("bot:")) return;
	await database.account(bot.accountId, (sql) =>
		sql.query("UPDATE bot_requests SET submission_id = $1 WHERE bot_id = $2 AND request_id = $3", [
			submissionId,
			bot.botId,
			input.requestId,
		]),
	);
}

/** Answers finished requests from bots that did not get a result yet. Called by the holder when the bot's work ends. */
export async function returnResults(config: BotMessagesConfig, bot: RunningBot): Promise<void> {
	const { accountId, botId, harness } = bot;
	const { rows } = await config.database.account(accountId, (sql) =>
		sql.query<{
			request_id: string;
			submission_id: string;
			from_bot: string;
			message_id: string;
			hop: number;
			result_sent: boolean;
		}>(
			"SELECT request_id, submission_id, from_bot, message_id, hop, result_sent FROM bot_requests WHERE bot_id = $1 AND submission_id IS NOT NULL",
			[botId],
		),
	);
	for (const row of rows) {
		const submission = await harness.submission(row.submission_id as never, context);
		const record = submission ? await submission.status(context) : undefined;
		if (record && record.status !== "done" && record.status !== "unanswered") continue;
		await config.database.account(accountId, (sql) =>
			sql.query("DELETE FROM bot_requests WHERE bot_id = $1 AND request_id = $2", [botId, row.request_id]),
		);
		if (row.result_sent || !record || record.status !== "done" || record.type !== "input") continue;
		const root = await harness.root(context);
		const answer = (await root.entries({ minEntryId: record.answer, maxEntryId: record.answer }, 1, undefined, context))
			.items[0];
		const reply = answer?.model?.[0] as { content?: { type: string; text?: string }[] } | undefined;
		const text = (reply?.content ?? [])
			.filter((block) => block.type === "text")
			.map((block) => block.text)
			.join("");
		if (!text) continue;
		const fromName = await config.database.account(
			accountId,
			async (sql) => (await new SettingsStore(sql, accountId, botId).read()).name,
		);
		const result: BotMessage = {
			id: `msg_${crypto.randomUUID()}`,
			fromBot: botId,
			fromName,
			toBot: row.from_bot,
			text: text.slice(0, MESSAGE_MAX),
			intent: "result",
			hop: row.hop,
			replyTo: row.message_id,
		};
		if (await receiveBotMessage(config, accountId, result).catch(() => false))
			await noteBotMessage(config, accountId, botId, "to", result);
	}
}

/** The owner's "Messaged <bot>" / "Message from <bot>" row in `botId`'s chat, and the sidebar line. */
async function noteBotMessage(
	config: BotMessagesConfig,
	accountId: string,
	botId: string,
	direction: "to" | "from",
	message: BotMessage,
): Promise<void> {
	const peerBotId = direction === "to" ? message.toBot : message.fromBot;
	const at = Date.now();
	const preview = await config.database.account(accountId, async (sql) => {
		await addHostEntry(sql, accountId, botId, {
			kind: "bot-message",
			id: `bm-${direction}-${message.id}`,
			direction,
			peerBotId,
			intent: message.intent,
			text: message.text,
			createdAt: at,
		});
		// The sidebar line, as the reference words it: "Messaged Page Tester: hello" / "Message from Page Tester: hi".
		const peer =
			direction === "from"
				? message.fromName
				: (await new SettingsStore(sql, accountId, message.toBot).read()).name || "another Bot";
		const text = previewLine(message.text);
		const line = direction === "to" ? `Messaged ${peer}` : `Message from ${peer}`;
		const preview = text ? `${line}: ${text}` : line;
		await noteActivity(sql, accountId, botId, preview, at);
		return preview;
	});
	await cardsChanged(config.pool, botId);
	await appendAccountEvent(config.pool, accountId, { kind: "bot-activity", botId, preview, at });
}
