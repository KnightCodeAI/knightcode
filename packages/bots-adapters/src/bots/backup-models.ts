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

/**
 * Models that failed lately, by "provider/modelId", account-wide: a model that did not answer rests for a while, and
 * conversations that moved to a backup stay on it until the rest is over instead of trying the failing model again at
 * every run. Each failure in a row makes the rest longer; an answer from the model ends it.
 */
export const MODEL_REST = "model-rest";
type Rests = Record<string, { until: number; failures: number }>;
const REST_FIRST_MS = 2 * 60_000;
const REST_MAX_MS = 6 * 3_600_000;

/** How long a model rests after its `failures`-th failure in a row: 2 minutes, then three times longer, at most 6 hours. */
export const restWindow = (failures: number) => Math.min(REST_FIRST_MS * 3 ** Math.max(0, failures - 1), REST_MAX_MS);

const rests = (sql: Sql, accountId: string) => readDoc<Rests>(sql, accountId, MODEL_REST, () => ({}));

/** The model failed: it rests, longer than last time when it failed before. */
async function rest(database: Database, accountId: string, key: string, now = Date.now()): Promise<void> {
	await database.account(accountId, async (sql) => {
		const all = await rests(sql, accountId);
		const failures = (all[key]?.failures ?? 0) + 1;
		await writeDoc(sql, accountId, MODEL_REST, { ...all, [key]: { until: now + restWindow(failures), failures } });
	});
}

/** Whether the model is resting now. */
async function resting(database: Database, accountId: string, key: string, now = Date.now()): Promise<boolean> {
	return database.account(accountId, async (sql) => ((await rests(sql, accountId))[key]?.until ?? 0) > now);
}

/** The model answered: its failures are forgotten. */
async function rested(database: Database, accountId: string, key: string): Promise<void> {
	await database.account(accountId, async (sql) => {
		const all = await rests(sql, accountId);
		if (!all[key]) return;
		const { [key]: _done, ...rest } = all;
		await writeDoc(sql, accountId, MODEL_REST, rest);
	});
}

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
		// The run ended some other way: a conversation still on a backup returns to the bot's own model unless it rests,
		// and one on the bot's own model just heard from it, so its failures are forgotten.
		if (state.tried.length === 0 && primary && failure === undefined)
			await rested(database, accountId, `${primary.provider}/${primary.modelId}`);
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
	if (tried.length > 0) await rest(database, accountId, tried.at(-1)!);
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
		// Every model failed: the conversation goes back to the bot's own, resting or not, for Try again.
		await backToOwn(true);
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
	// While the bot's own model rests after a failure, the conversation stays on the backup that answered.
	const backToOwn = async (anyway = false) => {
		if (state.tried.length === 0 || !primary) return;
		if (!anyway && (await resting(database, accountId, `${primary.provider}/${primary.modelId}`))) return;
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
