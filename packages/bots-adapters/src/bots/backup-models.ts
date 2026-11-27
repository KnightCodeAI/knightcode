// Backup models (spec section 5): when a bot's model does not answer (or is not available), the run carries on with the
// account's next backup model, at its own thinking level, and the chat says so; with none left it says what failed and
// where to add backups. A run that ended some other way returns a conversation still on a backup to the bot's own
// model. Copied from the Worker's BotObject (#fallBack) and user object (backupModels, setBackupModels), with
// bot/failure-text.ts; their edges changed to the account document `backup-models`, the bot's meta and the harness of
// the process holding the bot.
import { readDoc, writeDoc } from "@knightcode/bots-core/account";
import {
	accountModels,
	meta,
	type ModelsConfig,
	SettingsStore,
	setMeta,
	THINKING_CHOICES,
} from "@knightcode/bots-core/bots";
import { redactSecrets } from "@knightcode/bots-core/memory";
import { addHostEntry } from "@knightcode/bots-core/threads";
import { accountCredentials } from "@knightcode/bots-core/vault";
import { LiveDoc } from "@knightcode/durable";
import type { ModelRef as BackupModel } from "@knightcode/bots-protocol";
import type { Database, Sql } from "@knightcode/bots-ports";
import { BACKGROUND_CONTEXT as context } from "@knightcode/chord/context";
import type pg from "pg";
import type { RunningBot } from "../runs/runner.ts";
import { accountModelsWithLocal } from "../desktop/local-models.ts";
import type { DesktopRelay } from "../desktop/relay.ts";
import { cardsChanged } from "./actions.ts";

export const BACKUP_MODELS = "backup-models";

/** The account's backup models, in order. */
export function backupModels(sql: Sql, accountId: string): Promise<BackupModel[]> {
	return readDoc<BackupModel[]>(sql, accountId, BACKUP_MODELS, () => []);
}

/** Keeps only the account's own models, each once, at most five; a thinking level only where the model offers it. */
export async function setBackupModels(
	database: Database,
	config: { pool: pg.Pool; models: ModelsConfig; kek: CryptoKey; relay?: DesktopRelay },
	accountId: string,
	models: readonly BackupModel[],
): Promise<BackupModel[]> {
	// The same models the account's bots can reach.
	const registry = await accountModelsWithLocal({ ...config, database }, accountId);
	const available = new Map((await registry.getAvailable()).map((model) => [`${model.provider}/${model.id}`, model]));
	const seen = new Set<string>();
	const kept = models
		.filter((model) => {
			const key = `${model.provider}/${model.modelId}`;
			if (!available.has(key) || seen.has(key)) return false;
			seen.add(key);
			return true;
		})
		.map(({ provider, modelId, thinking }): BackupModel => {
			const offered =
				available.get(`${provider}/${modelId}`)?.reasoning &&
				thinking !== undefined &&
				(THINKING_CHOICES as readonly string[]).includes(thinking);
			return { provider, modelId, ...(offered ? { thinking } : {}) };
		})
		.slice(0, 5);
	await database.account(accountId, (sql) => writeDoc(sql, accountId, BACKUP_MODELS, kept));
	return kept;
}

export interface FallBackConfig {
	pool: pg.Pool;
	database: Database;
	models: ModelsConfig;
	kek: CryptoKey;
	/** The desktop relay, so backups on a local model server count. */
	relay?: DesktopRelay;
}

/**
 * A run is about to start on an idle bot: a conversation still on a backup returns to the bot's own model first, unless
 * the last run's failure is still to be handled (`fallBack`). The return also happens when a run ends well, but that
 * comes after its replies are delivered, and a message sent meanwhile would otherwise start on the backup.
 */
export async function returnToOwnModel(config: FallBackConfig, bot: RunningBot): Promise<void> {
	const run = await lastRun(config, bot);
	if (!run.fresh) await run.backToOwn();
}

/**
 * After a run ended: carries on with the next backup model when the bot's model failed. True when the run goes on, so
 * the caller leaves the run's other endings (a routine's outcome) to its next end.
 */
export async function fallBack(config: FallBackConfig, bot: RunningBot): Promise<boolean> {
	const { accountId, botId } = bot;
	const { database } = config;
	const { root, failure, fresh, state, primary, ownThinking, backToOwn } = await lastRun(config, bot);
	const setBotMeta = (key: string, value: string) =>
		database.account(accountId, (sql) => setMeta(sql, accountId, botId, key, value));
	if (!fresh || !failure) {
		// The run ended some other way: a conversation still on a backup returns to the bot's own model.
		await backToOwn();
		return false;
	}
	await setBotMeta("failure_seen", String(failure.taskId));
	const models = await accountModelsWithLocal(config, accountId);
	const key = (model: { provider: string; modelId: string }) => `${model.provider}/${model.modelId}`;
	const tried = [...state.tried];
	// The model that failed is the one the conversation was on: usually the bot's own, but the computer's model while the
	// bot worked its screen.
	const current = (await root.agent(context)).model ?? primary;
	if (tried.length === 0 && current) tried.push(key(current));
	const next = state.backups.find(
		(model) => !tried.includes(key(model)) && models.getModel(model.provider, model.modelId),
	);
	const nameOf = (model: { provider: string; modelId: string }) =>
		models.getModel(model.provider, model.modelId)?.name ?? model.modelId;
	const failed = tried.at(-1)?.split("/") ?? [];
	const failedName =
		failed.length > 1 ? nameOf({ provider: failed[0]!, modelId: failed.slice(1).join("/") }) : "The model";
	const why = failure.reason === "no_model" ? "is not available" : "did not answer";
	const detail = typeof failure.detail === "string" && failure.detail ? ` (${failureDetail(failure.detail)})` : "";
	const say = (text: string, retry = false) =>
		database.account(accountId, (sql) =>
			addHostEntry(sql, accountId, botId, {
				kind: "event",
				id: `event-${crypto.randomUUID()}`,
				text,
				createdAt: Date.now(),
				...(retry ? { retry: true } : {}),
			}),
		);
	if (!next) {
		// Nothing left to carry on with: the owner can try it again once the model is back.
		await say(
			`${failedName} ${why}${detail}. ${state.backups.length === 0 ? "Add backup models in Settings, AI providers, so your bots can carry on when this happens." : "The backup models were tried too."}`,
			true,
		);
		await backToOwn();
		await cardsChanged(config.pool, botId);
		return false;
	}
	await say(`${failedName} ${why}. Carrying on with ${nameOf(next)}.`);
	await setBotMeta("backup_tried", JSON.stringify([...tried, key(next)]));
	// A backup with a thinking level of its own runs at it; one without runs at the bot's.
	await root.configure(
		{
			model: { provider: next.provider, modelId: next.modelId },
			thinkingLevel: (next.thinking as never) ?? ownThinking,
		},
		context,
	);
	await cardsChanged(config.pool, botId);
	await root.submit({ type: "continue", requestId: `backup:${String(failure.taskId)}` }, context);
	return true;
}

/** How the bot's last run ended, its backup state, and the return to its own model. */
async function lastRun(config: FallBackConfig, bot: RunningBot) {
	const { accountId, botId, harness } = bot;
	const { database } = config;
	const root = await harness.root(context);
	const failure = (await harness.snapshot(LiveDoc, root.id, context))?.runFailure;
	const state = await database.account(accountId, async (sql) => {
		const settings = await new SettingsStore(sql, accountId, botId).read();
		return {
			settings,
			seen: await meta(sql, botId, "failure_seen"),
			tried: JSON.parse((await meta(sql, botId, "backup_tried")) || "[]") as string[],
			backups: await backupModels(sql, accountId),
		};
	});
	const primary = state.settings.model;
	// The bot's own thinking level, which a backup's own level replaces only while the backup answers.
	const ownThinking = (state.settings.thinking ?? "off") as never;
	const fresh =
		failure !== undefined &&
		String(failure.taskId) !== state.seen &&
		(failure.reason === "model_error" || failure.reason === "no_model");
	const backToOwn = async () => {
		if (state.tried.length === 0 || !primary) return;
		await root.configure({ model: primary, thinkingLevel: ownThinking }, context);
		await database.account(accountId, (sql) => setMeta(sql, accountId, botId, "backup_tried", ""));
	};
	return { root, failure, fresh, state, primary, ownThinking, backToOwn };
}

/**
 * A model's error as a person can read it in the chat: the message inside a provider's JSON answer when there is one
 * (`401: {"error":{"message":"…"}}` reads as the message), on one line, cut at a word instead of mid-word. Keys,
 * tokens and card numbers a provider echoes back are redacted first: the chat is no place for them.
 */
export function failureDetail(detail: string, max = 240): string {
	let text = redactSecrets(detail).replace(/\s+/g, " ").trim();
	// A block page from the provider's front door (a CDN refusing the connection) arrives as a whole HTML document:
	// its words say what happened; its markup and the visitor's IP do not belong in the chat.
	if (/^(?:\d{3}:?\s*)?(?:<!doctype html|<html)/i.test(text)) {
		const words = text
			.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ")
			.replace(/<[^>]*>/g, " ")
			.replace(/\[IP:[^\]]*\]/g, " ")
			.replace(/\s+/g, " ")
			.trim();
		text = `its server sent a web page instead of an answer${words ? `: ${words}` : ""}`;
	}
	const inner = /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(text);
	let plain = text;
	if (inner) {
		try {
			plain = JSON.parse(`"${inner[1]}"`) as string;
		} catch {
			plain = inner[1]!;
		}
	}
	// The sentence around it ends with its own full stop.
	plain = plain.replace(/[.\s]+$/, "");
	if (plain.length <= max) return plain;
	const cut = plain.slice(0, max);
	return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), max - 40))}…`;
}
