// Messages between the owner's bots (spec section 11): message_bot sends a request, question, status or result to
// another of the owner's bots, which wakes and takes it as outside text in its own run; a delivery seen before is
// dropped, a bot of another account refuses it, and a chain stops after six hops. The answer to anything but a result
// goes back as a result when the receiving bot's run settles, unless it sent one itself or answered PASS; its answer to
// a result is for the owner. Both chats show a "Messaged"/"Message from" row, and
// the sidebar says so. Files go with a message from the sender's computer, into the owner's Library for the receiving
// bot, and onto its computer in ~/from-bots/<sender>/. Copied from the Worker's BotObject (#sendBotMessage,
// receiveBotMessage, #receiveFiles, #noteBotMessage, #returnResults); their edges changed to the account's Postgres
// scope, the runner's inputs and the host's hooks.
import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import { markOutside } from "@knightcode/bots-core/approvals";
import { capName, capResets, reachedCap } from "@knightcode/bots-core/billing";
import { noteCap } from "./caps.ts";
import { isPaused, meta, noteActivity, SettingsStore, setMeta } from "@knightcode/bots-core/bots";
import { type BotMessage, MESSAGE_MAX, type SendResult } from "@knightcode/bots-core/groups";
import { type FileStore, getFile, putFile } from "@knightcode/bots-core/files";
import { addHostEntry, botMessageInput, isQuiet } from "@knightcode/bots-core/threads";
import { appendAccountEvent } from "@knightcode/bots-db";
import { previewLine } from "@knightcode/bots-protocol";
import type { Database } from "@knightcode/bots-ports";
import type pg from "pg";
import type { BotRunner, RunningBot } from "../runs/runner.ts";
import { type BotInput, wakeBot, wakeRun } from "../runs/wake.ts";
import { cardsChanged, RUN_KEY } from "./actions.ts";
import { botComputerName } from "./bot-computer.ts";
import { acquireComputer, type BotComputersConfig, onComputer, releaseHold } from "./computers.ts";

const context = BACKGROUND_CONTEXT;

/** What messages between bots run on. */
export interface BotMessagesConfig {
	pool: pg.Pool;
	database: Database;
	runner(): BotRunner;
	/** The file store a message's files are kept in; without it files are not sent. */
	files?: FileStore;
	/** The computers a message's files are copied onto. */
	computers?: BotComputersConfig;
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
	/** Reads a file from the sender's computer; undefined when it has none. */
	readFile?: (path: string) => Promise<{ name: string; bytes: Uint8Array } | { error: string }>,
): Promise<SendResult> {
	const files: NonNullable<BotMessage["files"]> = [];
	for (const path of message.paths ?? []) {
		if (!readFile || !config.files)
			return {
				ok: false,
				reason: "Nothing was sent: you have no computer to send files from. Send the message without files.",
			};
		const read = await readFile(path);
		if ("error" in read) return { ok: false, reason: `Nothing was sent. ${read.error}` };
		// The copy is the recipient's: it shows in that bot's Library.
		const ref = await putFile(
			config.files,
			accountId,
			{ name: read.name, kind: "bot-output", botId: message.toBot },
			read.bytes,
		);
		files.push({ id: ref.id, name: ref.name, size: ref.size });
	}
	const pausedName = await config.database.account(accountId, async (sql) =>
		(await isPaused(sql, accountId, message.toBot))
			? (await new SettingsStore(sql, accountId, message.toBot).read()).name
			: undefined,
	);
	if (pausedName !== undefined)
		return {
			ok: false,
			reason: `${pausedName} is paused by the owner, so nothing was sent. Do not try to reach it another way; tell the owner if you need it.`,
		};
	// A usage cap the recipient has reached holds messages from other bots: nobody is waiting on that work.
	const capped = await config.database.account(accountId, async (sql) => {
		const cap = await reachedCap(sql, accountId, message.toBot, false);
		if (!cap) return undefined;
		const name = (await new SettingsStore(sql, accountId, message.toBot).read()).name;
		const noted = await noteCap(sql, accountId, message.toBot, cap, "A message from another bot was not taken.");
		return {
			noted,
			reason: `Nothing was sent to ${name}: ${capName(cap, name)} is reached, and nobody is waiting on this work. It starts again by itself ${capResets(cap)}. Say that in one line and stop. Do not retry, and do not hand this to another bot to work around the cap.`,
		};
	});
	if (capped) {
		// The note shows in the recipient's chat even while it is open nowhere.
		if (capped.noted) await wakeBot(config.pool, config.runner(), accountId, message.toBot);
		return { ok: false, reason: capped.reason };
	}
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
		...(files.length ? { files } : {}),
	};
	// A result (or status) to a bot that messaged this one: it has replied, so the automatic reply is no longer needed.
	if (message.intent === "result" || message.intent === "status")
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
 * for a bot that is not the account's. It wakes the bot; the answer to anything but a result goes back when this bot's
 * run settles, so two bots can talk without either having to message the other again.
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
		// A result answers what this bot asked: its answer to it is for the owner (host.ts reads this).
		await setMeta(sql, accountId, message.toBot, "chain_intent", message.intent);
		await markOutside(sql, accountId, message.toBot, RUN_KEY, "bot");
		if (message.intent !== "result")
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
		content: `${botMessageInput(message.fromName, message.intent, message.text)}${await receiveFiles(config, accountId, message)}`,
		whenBusy: "followUp",
	});
	return true;
}

/**
 * Copies files from the owner's Library into `~/<folder>/` on the bot's computer; answers the path of each one copied,
 * by file id. Nothing is copied for a bot without a computer, and a copy that fails leaves the file out.
 */
export async function copyFilesToComputer(
	config: { database: Database; computers?: BotComputersConfig; files?: FileStore },
	accountId: string,
	botId: string,
	folder: string,
	list: readonly { id: string; name: string }[],
): Promise<Map<string, string>> {
	const copied = new Map<string, string>();
	const { computers, files } = config;
	if (!computers || !files || list.length === 0) return copied;
	const access = await config.database.account(
		accountId,
		async (sql) => (await new SettingsStore(sql, accountId, botId).read()).computerAccess,
	);
	if (!access) return copied;
	const computer = await botComputerName(config.database, accountId, botId);
	const held = await acquireComputer(computers, computer, botId, "run").catch(() => undefined);
	if (!held || !("holdId" in held)) return copied;
	try {
		await onComputer(computers, computer, botId, async (env) => {
			for (const file of list) {
				const stored = await getFile(files, accountId, file.id);
				if (!stored) continue;
				const written = await env.writeFile(`${env.cwd}/${folder}/${safeName(file.name)}`, stored.body, context);
				if (written.ok) copied.set(file.id, `~/${folder}/${safeName(file.name)}`);
			}
		});
	} catch (error) {
		console.error(`bot ${botId}: files were not copied to ~/${folder}`, error);
	} finally {
		await releaseHold(computers, computer, held.holdId).catch(() => undefined);
	}
	return copied;
}

/**
 * Copies a message's files into `~/from-bots/<sender>/` on the receiving bot's computer, and says where they are.
 * Without a computer (or when the copy fails) the files stay in the owner's Library and the note says so.
 */
async function receiveFiles(config: BotMessagesConfig, accountId: string, message: BotMessage): Promise<string> {
	if (!message.files?.length) return "";
	const folder = `from-bots/${message.fromName.replace(/[^\w.-]+/g, "-") || "bot"}`;
	const copied = await copyFilesToComputer(config, accountId, message.toBot, folder, message.files);
	const lines = message.files.map((file) =>
		copied.has(file.id)
			? `- ${copied.get(file.id)} (${file.size} bytes)`
			: `- ${safeName(file.name)} (${file.size} bytes): not on your computer; the owner has it in your Library`,
	);
	return `\nFiles sent with it:\n${lines.join("\n")}`;
}

const safeName = (name: string) => name.replace(/[/\\]+/g, "-");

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
	let again = false;
	for (const row of rows) {
		const submission = await harness.submission(row.submission_id as never, context);
		const record = submission ? await submission.status(context) : undefined;
		if (record && record.status !== "done" && record.status !== "unanswered") continue;
		const answered = !row.result_sent && record?.status === "done" && record.type === "input";
		const root = await harness.root(context);
		const answer = answered
			? (await root.entries({ minEntryId: record.answer, maxEntryId: record.answer }, 1, undefined, context)).items[0]
			: undefined;
		const reply = answer?.model?.[0] as { content?: { type: string; text?: string }[] } | undefined;
		const text = (reply?.content ?? [])
			.filter((block) => block.type === "text")
			.map((block) => block.text)
			.join("");
		// A run that ended without words stopped for the owner (a card): the asking bot gets the answer of the run the
		// owner's answer starts, once that one is admitted (it may already be, when the owner answered quickly).
		if (answered && !text) {
			const started = await config.database.account(accountId, (sql) => meta(sql, botId, "after_card_submission"));
			if (started && Number(started) > Number(row.submission_id)) {
				await config.database.account(accountId, (sql) =>
					sql.query("UPDATE bot_requests SET submission_id = $1 WHERE bot_id = $2 AND request_id = $3", [
						started,
						botId,
						row.request_id,
					]),
				);
				again = true;
			}
			continue;
		}
		await config.database.account(accountId, (sql) =>
			sql.query("DELETE FROM bot_requests WHERE bot_id = $1 AND request_id = $2", [botId, row.request_id]),
		);
		// PASS: it chose to say nothing back.
		if (!answered || !text || isQuiet(text)) continue;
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
	// A request moved to an already finished run is answered now.
	if (again) await returnResults(config, bot);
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
