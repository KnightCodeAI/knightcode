// What a bot's harness runs with on Node, in whichever process holds the bot: its agent (the bot's extension and the
// account's models), its live view written to `bot_frames` for every process's sockets, and its status and newest
// reply recorded for the account's bot list, each change sent as an account event. The Worker's BotObject did this
// in the object (#startLive, #arm, #recordActivity); here the holder does it, so a bot behaves the same on any process.
import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import { encodeFrame, previewLine, type ServerFrame } from "@knightcode/bots-protocol";
import {
	botExtensions,
	botModel,
	type ModelsConfig,
	accountModels,
	noteActivity,
	setBotStatus,
	SettingsStore,
} from "@knightcode/bots-core/bots";
import { botKnowledge } from "@knightcode/bots-core/files";
import { accountCredentials } from "@knightcode/bots-core/vault";
import { LiveView } from "@knightcode/bots-core/threads";
import { appendAccountEvent, appendFrame, latestFrameVersion, scopedDatabase } from "@knightcode/bots-db";
import { createRegistry, type Extension, type Wake } from "@knightcode/durable";
import type { ObjectStorage } from "@knightcode/bots-ports";
import type pg from "pg";
import type { BotHarnessOptions, RunningBot } from "../runs/runner.ts";

const context = BACKGROUND_CONTEXT;

/** The runner hooks of the bot host; pass them to `createBotRunner` (with the inputs' hooks after `onOpen`). */
export interface BotHost {
	harnessOptions(botId: string, accountId: string): BotHarnessOptions;
	onOpen(bot: RunningBot): Promise<void>;
	onWake(bot: RunningBot, wake: Wake): Promise<void>;
	onClose(bot: RunningBot): Promise<void>;
}

interface Hosted {
	stopWatch(): Promise<unknown>;
	/** Frame writes, one at a time in version order. */
	writing: Promise<void>;
	/** The text of the newest answer this run, for the sidebar when the run ends. */
	lastReply?: string;
}

/** What the bots run with besides the database: the account's models, and the file store's object storage and key. */
export interface BotHostConfig {
	models: ModelsConfig;
	storage: ObjectStorage;
	/** The key-encryption key (ENCRYPTION_KEY). */
	kek: CryptoKey;
}

/** The host over `pool`. */
export function createBotHost(pool: pg.Pool, config: BotHostConfig): BotHost {
	const database = scopedDatabase(pool);
	const files = { database, storage: config.storage, kek: config.kek };
	const hosted = new Map<string, Hosted>();
	// The extensions a bot's harness opened with, until onOpen takes them into the bot's entry.
	const opening = new Map<string, Extension[]>();
	const settingsOf = (botId: string, accountId: string) =>
		database.account(accountId, (sql) => new SettingsStore(sql, accountId, botId).read());
	const extensionsOf = (botId: string, accountId: string) => {
		const { core, toolSearch } = botExtensions({
			settings: () => settingsOf(botId, accountId),
			knowledge: botKnowledge(files, accountId, botId),
			onReply: (text) => {
				const entry = hosted.get(botId);
				if (entry) entry.lastReply = text;
			},
		});
		return [core, toolSearch];
	};

	return {
		harnessOptions(botId, accountId) {
			const registry = createRegistry();
			const extensions = extensionsOf(botId, accountId);
			for (const extension of extensions) registry.install(extension);
			opening.set(botId, extensions);
			// The account's own provider credentials: a connected provider answers, an OAuth sign-in refreshes as needed.
			return { models: accountModels(config.models, accountCredentials(database, config.kek, accountId)), registry };
		},

		async onOpen(bot) {
			const { botId, accountId, harness } = bot;
			const extensions = opening.get(botId)!;
			opening.delete(botId);
			const model = await database.account(accountId, (sql) => botModel(sql, botId));
			const settings = await settingsOf(botId, accountId);
			// Created on the bot's first open with its model; afterwards the stored agent stands and changes arrive as
			// inputs (`configure`), so a reopened bot keeps what it was told.
			const root = await harness.root(context, {
				agent: {
					...(model ? { model } : {}),
					...(settings.thinking ? { thinkingLevel: settings.thinking as never } : {}),
					extensions,
				},
			});
			const live = new LiveView((query, limit, ctx) => root.entries(query, limit, undefined, ctx));
			// Versions continue after the newest stored one, so no socket mistakes this view's frames for older ones.
			live.version = Math.max(live.version, (await latestFrameVersion(pool, accountId, botId)) + 1);
			const watch = await root.watch(context);
			const entry: Hosted = { stopWatch: () => watch.stop(), writing: Promise.resolve() };
			hosted.set(botId, entry);
			const write = (frame: ServerFrame & { version: number }, kind: "view" | "ops") => {
				entry.writing = entry.writing
					.then(() => appendFrame(pool, accountId, botId, { version: frame.version, kind, frame: encodeFrame(frame) }))
					.catch((error: unknown) => console.error(`bot ${botId}: a frame was not stored`, error));
				return entry.writing;
			};
			live.update(watch.value);
			// The base every socket starts from: a full view at this instance's first version.
			await write({ type: "view", botId, version: live.version, view: live.view }, "view");
			// Awaiting each write is the backpressure: changes committed meanwhile arrive folded into the next call, so a
			// fast stream becomes fewer, larger frames rather than a queue of transactions.
			watch.start(async (call) => {
				if (call.kind !== "value") return;
				const delivery = live.update(call.value);
				if (delivery) await write({ ...delivery, botId } as ServerFrame & { version: number }, delivery.type);
			});
		},

		async onWake(bot, wake) {
			const { botId, accountId } = bot;
			// Every start and end of work passes here, so the bot list hears both at once.
			const status = wake.active ? "working" : "idle";
			const changed = await database.account(accountId, (sql) => setBotStatus(sql, accountId, botId, status));
			if (changed) await appendAccountEvent(pool, accountId, { kind: "bot-status", botId, status });
			const entry = hosted.get(botId);
			if (wake.active || !entry?.lastReply) return;
			const preview = previewLine(entry.lastReply);
			entry.lastReply = undefined;
			if (!preview) return;
			const at = Date.now();
			await database.account(accountId, (sql) => noteActivity(sql, accountId, botId, preview, at));
			await appendAccountEvent(pool, accountId, { kind: "bot-activity", botId, preview, at });
		},

		async onClose(bot) {
			const entry = hosted.get(bot.botId);
			hosted.delete(bot.botId);
			if (!entry) return;
			await entry.stopWatch();
			await entry.writing;
		},
	};
}
