// A bot's own settings change (update_bot) and its Undo, in any process: the change is applied in the account's scope,
// then what follows it: a new model or thinking level reaches the conversation from its next request, a power turned
// off takes its tools at once, a new name brings its mail address (the old one keeps delivering), and a change from chat
// shows as one card with Undo. Copied from the Worker's BotObject (#settingsRules, #changedFromChat, undoSettings,
// #settingsChanged); their edges changed to the account's Postgres scope, the bot's queued input and the fanout.
import { getSupportedThinkingLevels } from "@knightcode/ai/models";
import { readAccount } from "@knightcode/bots-core/account";
import { isOutside } from "@knightcode/bots-core/approvals";
import {
	accountModels,
	botEntity,
	type BotSettings,
	type ModelsConfig,
	nameTaken,
	SettingsStore,
	type UpdateBotInput,
	modelCostNote,
	updateBotFromChat,
} from "@knightcode/bots-core/bots";
import { claimNameAddress } from "@knightcode/bots-core/mail";
import { addCard } from "@knightcode/bots-core/threads";
import { accountCredentials } from "@knightcode/bots-core/vault";
import { appendAccountEvent, publish, topics } from "@knightcode/bots-db";
import type { Database, Sql } from "@knightcode/bots-ports";
import type pg from "pg";
import { queueInput } from "../runs/wake.ts";
import { RUN_KEY } from "./actions.ts";
import { accountModelsWithLocal } from "../desktop/local-models.ts";
import type { DesktopRelay } from "../desktop/relay.ts";

export interface SelfSettingsConfig {
	pool: pg.Pool;
	database: Database;
	models: ModelsConfig;
	kek: CryptoKey;
	/** The domain bots' addresses are on, for a new name's address. */
	mailDomain?: string;
	/** The desktop relay, so a model on a local server counts as the owner's. */
	relay?: DesktopRelay;
}

/** Applies the bot's own change and what follows it, with its card in the chat; the settings after. */
export async function updateOwnSettings(
	config: SelfSettingsConfig,
	accountId: string,
	botId: string,
	input: UpdateBotInput,
): Promise<BotSettings & { cost?: string }> {
	const { database } = config;
	const models = await accountModelsWithLocal(config, accountId);
	const { before, next } = await database.account(accountId, async (sql) => {
		const store = new SettingsStore(sql, accountId, botId);
		const before = await store.read();
		if (input.name !== undefined && input.name.trim() !== before.name && (await nameTaken(sql, input.name, botId)))
			throw new Error(`You already have a bot called ${input.name.trim()}. Pick another name.`);
		const next = await updateBotFromChat(store, input, {
			outside: await isOutside(sql, botId, RUN_KEY),
			model: async (provider, modelId) => {
				const model = models.getModel(provider, modelId);
				return model ? { thinking: getSupportedThinkingLevels(model) } : undefined;
			},
		});
		await applied(config, sql, accountId, botId, before, next);
		await changeCard(sql, accountId, botId, before, next);
		return { before, next };
	});
	await announced(config, accountId, botId, before, next);
	// A new model: what the bot's last 30 days would have cost on it, so the owner hears the effect before it adds up.
	const changed =
		next.model && (next.model.provider !== before.model?.provider || next.model.modelId !== before.model?.modelId);
	if (!changed) return next;
	const used = await database.account(accountId, async (sql) => {
		const { rows } = await sql.query<{ input: string | null; output: string | null; cost: number | null }>(
			"SELECT SUM(input) AS input, SUM(output) AS output, SUM(cost) AS cost FROM usage WHERE bot_id = $1 AND at > $2",
			[botId, Date.now() - 30 * 24 * 60 * 60 * 1000],
		);
		return {
			input: Number(rows[0]?.input ?? 0),
			output: Number(rows[0]?.output ?? 0),
			cost: Number(rows[0]?.cost ?? 0),
		};
	});
	const model = models.getModel(next.model!.provider, next.model!.modelId);
	const cost = modelCostNote(used, model ? { input: model.cost.input, output: model.cost.output } : undefined);
	return cost ? { ...next, cost } : next;
}

/** Undoes the bot's newest settings change (from chat or the settings screen); undefined when there is none. */
export async function undoOwnSettings(
	config: SelfSettingsConfig,
	accountId: string,
	botId: string,
): Promise<BotSettings | undefined> {
	const changed = await config.database.account(accountId, async (sql) => {
		const store = new SettingsStore(sql, accountId, botId);
		const before = await store.read();
		const restored = await store.undo();
		if (!restored) return undefined;
		await applied(config, sql, accountId, botId, before, restored);
		return { before, restored };
	});
	if (!changed) return undefined;
	await announced(config, accountId, botId, changed.before, changed.restored);
	return changed.restored;
}

/** In the change's transaction: the new model queued for the run, and a new name's address claimed. */
async function applied(
	config: SelfSettingsConfig,
	sql: Sql,
	accountId: string,
	botId: string,
	before: BotSettings,
	next: BotSettings,
): Promise<void> {
	if (next.name !== before.name && config.mailDomain)
		await claimNameAddress(
			sql,
			config.mailDomain,
			(await readAccount(sql, accountId)).handle,
			botId,
			accountId,
			next.name,
		);
	const modelChanged = JSON.stringify(next.model) !== JSON.stringify(before.model);
	if ((modelChanged && next.model) || next.thinking !== before.thinking)
		await queueInput(sql, accountId, botId, {
			kind: "configure",
			requestId: `settings:${crypto.randomUUID()}`,
			change: {
				...(modelChanged && next.model ? { model: next.model } : {}),
				...(next.thinking !== before.thinking && next.thinking ? { thinkingLevel: next.thinking as never } : {}),
			},
		});
}

/** After it commits: the run told of a new model, the tools rebuilt for a power changed, the cards and bot list shown. */
async function announced(
	config: SelfSettingsConfig,
	accountId: string,
	botId: string,
	before: BotSettings,
	next: BotSettings,
): Promise<void> {
	if (JSON.stringify(next) === JSON.stringify(before)) return;
	if (JSON.stringify(next.model) !== JSON.stringify(before.model) || next.thinking !== before.thinking)
		await publish(config.pool, { topic: topics.botWork(botId) });
	if (next.computerAccess !== before.computerAccess || next.approvals !== before.approvals)
		await publish(config.pool, { topic: topics.botTools(botId) });
	await publish(config.pool, { topic: topics.botCards(botId) });
	await appendAccountEvent(config.pool, accountId, {
		kind: "bot",
		bot: await config.database.account(accountId, (sql) => botEntity(sql, accountId, botId)),
	});
}

const LABEL = {
	name: "name",
	purpose: "purpose",
	instructions: "instructions",
	model: "model",
	thinking: "thinking",
	computerAccess: "computer access",
	sites: "sites",
} as const;

/** One card in the chat showing what the bot changed, with Undo; none when nothing shown changed. */
async function changeCard(sql: Sql, accountId: string, botId: string, before: BotSettings, next: BotSettings) {
	const sitesShown = (sites: BotSettings["sites"]) =>
		[
			sites?.only ? `only: ${sites.only.join(", ") || "none"}` : "",
			sites?.never?.length ? `never: ${sites.never.join(", ")}` : "",
		]
			.filter(Boolean)
			.join("; ") || "any site";
	const shown = (value: unknown, field?: string) =>
		field === "sites"
			? sitesShown(value as BotSettings["sites"])
			: value === undefined
				? "none"
				: typeof value === "boolean"
					? value
						? "on"
						: "off"
					: typeof value === "object" && value
						? Object.values(value).join("/")
						: String(value);
	const fields = (Object.keys(LABEL) as (keyof typeof LABEL)[]).filter(
		(field) => JSON.stringify(next[field]) !== JSON.stringify(before[field]),
	);
	if (fields.length === 0) return;
	const clip = (text: string) => (text.length > 80 ? `${text.slice(0, 79)}…` : text);
	await addCard(sql, accountId, botId, {
		type: "settings-change",
		field: fields.map((field) => LABEL[field]).join(", "),
		before: clip(fields.map((field) => shown(before[field], field)).join(" · ")),
		after: clip(fields.map((field) => shown(next[field], field)).join(" · ")),
		undone: false,
	});
}
