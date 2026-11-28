// What a client's frame for a bot does, from either socket: a message (with its reply context and the files the owner
// attached) goes to the bot's run, steering it while it works; Stop ends the run; an answer to a question or takeover
// card goes to the bot as a note. Each is committed first and the bot woken where this process is, or told on its work
// topic (`wakeRun`). Copied from the Worker's BotObject.submit, stop and answerOwnerCard.
import {
	answerOpenQuestions,
	answerOwnerCard,
	type BotComputersConfig,
	cardsChanged,
	copyFilesToComputer,
	type BotRunner,
	type OwnerAnswerConfig,
	ownerSpoke,
	wakeBot,
	wakeRun,
} from "@knightcode/bots-adapters";
import type { Principal } from "@knightcode/bots-core/auth";
import { capName, capResets, reachedCap } from "@knightcode/bots-core/billing";
import {
	accountModels,
	botModel,
	isPaused,
	meta,
	type ModelsConfig,
	ownedBot,
	pausedText,
	SettingsStore,
} from "@knightcode/bots-core/bots";
import { type FileStore, withAttachedFiles } from "@knightcode/bots-core/files";
import { accountCredentials } from "@knightcode/bots-core/vault";
import { addHostEntry, hostEntry, viewOfFrames, withReplyContext } from "@knightcode/bots-core/threads";
import { framesSince } from "@knightcode/bots-db";
import type { Database } from "@knightcode/bots-ports";
import type { Bot, ClientFrame } from "@knightcode/bots-protocol";
import type pg from "pg";

/** What a bot's frames need. */
export interface BotWork {
	pool: pg.Pool;
	database: Database;
	runner: BotRunner;
	files: FileStore;
	models: ModelsConfig;
	/** What answering a question or takeover card runs on. */
	cards: OwnerAnswerConfig;
	/** The bots' computers, where attached files the model cannot read inline are copied. */
	computers?: BotComputersConfig;
}

/** Handles one frame for `botId` from the account `principal` acts for. Throws `BotError` for a bot it does not own. */
export async function botFrame(
	work: BotWork,
	principal: Pick<Principal, "accountId">,
	botId: string,
	frame: Extract<ClientFrame, { botId: string }>,
): Promise<void> {
	const { accountId } = principal;
	await work.database.account(accountId, (sql) => ownedBot(sql, botId));
	if (frame.type === "submit" && (await pausedNote(work, accountId, botId))) return;
	if (frame.type === "submit" && (await cappedNote(work, accountId, botId))) return;
	if (frame.type === "submit") {
		// What the person answered travels with the message, so the model reads it and the transcript shows it.
		const replied = frame.replyTo
			? viewOfFrames(await framesSince(work.pool, accountId, botId, undefined)).entries.find((entry) => entry.id === frame.replyTo)
			: undefined;
		await ownerSpoke(work.database, accountId, botId, frame.text, replied?.kind === "message" ? replied.text : undefined);
		// A typed reply answers a question still open (one without choices can only be answered so).
		await answerOpenQuestions(work.cards, accountId, botId, frame.text);
		const typed = withReplyContext(frame.text, {
			...(frame.replyTo ? { replyTo: frame.replyTo } : {}),
			...(frame.quote !== undefined ? { quote: frame.quote } : {}),
			...(replied?.kind === "message" ? { replyText: replied.text } : {}),
		});
		const attachments = frame.attachments ?? [];
		// A PDF or an Office file goes onto the bot's computer, where its own tools open it.
		const toComputer = (files: readonly { id: string; name: string }[]) =>
			copyFilesToComputer({ database: work.database, files: work.files, ...(work.computers ? { computers: work.computers } : {}) }, accountId, botId, "attachments", files);
		const content = attachments.length ? await withAttachedFiles(work.files, accountId, typed, attachments, await seesImages(work, accountId, botId), toComputer) : typed;
		await wakeRun(work.pool, work.runner, accountId, botId, { requestId: frame.requestId, content, recall: frame.text });
	} else if (frame.type === "stop") await wakeRun(work.pool, work.runner, accountId, botId, { kind: "stop", requestId: crypto.randomUUID() });
	else if (frame.type === "answer") await answerOwnerCard(work.cards, accountId, botId, frame.entryId, frame.value);
	else if (frame.type === "retry") await retryRun(work, accountId, botId, frame.entryId);
}

/** A paused bot takes no message: the chat says so, once while it stays paused. True when it is paused. */
async function pausedNote(work: BotWork, accountId: string, botId: string): Promise<boolean> {
	const added = await work.database.account(accountId, async (sql) => {
		if (!(await isPaused(sql, accountId, botId))) return undefined;
		const name = (await new SettingsStore(sql, accountId, botId).read()).name;
		await addHostEntry(sql, accountId, botId, {
			kind: "event",
			id: `paused-${botId}`,
			text: pausedText(name),
			createdAt: Date.now(),
		});
		return true;
	});
	if (added) await cardsChanged(work.pool, botId);
	return added === true;
}

/**
 * A usage cap the owner set to stop everything, reached: their message does not start the bot, and the chat says why
 * (one note, moved to the end each time). True when the message is held.
 */
async function cappedNote(work: BotWork, accountId: string, botId: string): Promise<boolean> {
	const held = await work.database.account(accountId, async (sql) => {
		const cap = await reachedCap(sql, accountId, botId, true);
		if (!cap) return false;
		const name = (await new SettingsStore(sql, accountId, botId).read()).name;
		const said = capName(cap, name);
		await addHostEntry(sql, accountId, botId, {
			kind: "event",
			id: `capped-${botId}`,
			text: `${said[0]!.toUpperCase()}${said.slice(1)} is reached, and your caps stop your own messages too, so this one was not sent to the model. Raise the cap in Settings, Usage, or send it again ${capResets(cap)}.`,
			createdAt: Date.now(),
		});
		return true;
	});
	if (held) {
		await cardsChanged(work.pool, botId);
		// Opened, so the note shows even while the bot runs nowhere.
		await wakeBot(work.pool, work.runner, accountId, botId);
	}
	return held;
}

/**
 * The owner's Try again on the note that ended a failed run: the model is asked again where the run stopped. Only from
 * a note that offers it, while the bot is not working; the note stops offering it, so a second tap does nothing.
 */
async function retryRun(work: BotWork, accountId: string, botId: string, entryId: string): Promise<void> {
	const offered = await work.database.account(accountId, async (sql) => {
		const entry = await hostEntry(sql, botId, entryId);
		if (entry?.kind !== "event" || !entry.retry || (await meta(sql, botId, "status")) === "working") return false;
		const { retry: _used, ...plain } = entry;
		await addHostEntry(sql, accountId, botId, plain);
		return true;
	});
	if (offered) await wakeRun(work.pool, work.runner, accountId, botId, { kind: "retry", requestId: `retry:${entryId}` });
}

/** Whether the bot's model takes images, so an attached picture goes in as an image rather than a note. */
async function seesImages(work: BotWork, accountId: string, botId: string): Promise<boolean> {
	const model = await work.database.account(accountId, (sql) => botModel(sql, botId));
	const models = accountModels(work.models, accountCredentials(work.database, work.files.kek, accountId));
	return model !== undefined && (models.getModel(model.provider, model.modelId)?.input ?? []).includes("image");
}

/** Tells the bot's run its model changed: the run uses it from its next request. */
export async function botModelChanged(work: BotWork, accountId: string, botId: string, model: Bot["model"]): Promise<void> {
	await wakeRun(work.pool, work.runner, accountId, botId, {
		kind: "configure",
		requestId: crypto.randomUUID(),
		change: { model: { provider: model.provider, modelId: model.modelId }, ...(model.thinking ? { thinkingLevel: model.thinking as never } : {}) },
	});
}
