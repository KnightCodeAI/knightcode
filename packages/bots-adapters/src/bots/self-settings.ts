// update_bot in the process holding the bot: the change is applied in the account's scope, then what follows it is done
// here: a new model or thinking level reaches the conversation from its next request, a power turned off takes its
// tools at once, and a new name brings its mail address (the old one keeps delivering). Copied from the Worker's
// BotObject (#settingsRules, the settingsChanged and nameRefused hooks of its tools); their edges changed to the
// account's Postgres scope, the bot's queued input and the fanout.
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
	updateBotFromChat,
} from "@knightcode/bots-core/bots";
import { claimNameAddress } from "@knightcode/bots-core/mail";
import { accountCredentials } from "@knightcode/bots-core/vault";
import { appendAccountEvent, publish, topics } from "@knightcode/bots-db";
import type { Database } from "@knightcode/bots-ports";
import type pg from "pg";
import { queueInput } from "../runs/wake.ts";
import { RUN_KEY } from "./actions.ts";

export interface SelfSettingsConfig {
	pool: pg.Pool;
	database: Database;
	models: ModelsConfig;
	kek: CryptoKey;
	/** The domain bots' addresses are on, for a new name's address. */
	mailDomain?: string;
}

/** Applies the bot's own change and what follows it; the settings after. */
export async function updateOwnSettings(
	config: SelfSettingsConfig,
	accountId: string,
	botId: string,
	input: UpdateBotInput,
): Promise<BotSettings> {
	const { database } = config;
	const models = accountModels(config.models, accountCredentials(database, config.kek, accountId));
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
		if (modelChanged || next.thinking !== before.thinking)
			await queueInput(sql, accountId, botId, {
				kind: "configure",
				requestId: `self-settings:${crypto.randomUUID()}`,
				change: {
					...(modelChanged && next.model ? { model: next.model } : {}),
					...(next.thinking !== before.thinking && next.thinking ? { thinkingLevel: next.thinking as never } : {}),
				},
			});
		return { before, next };
	});
	if (JSON.stringify(next) === JSON.stringify(before)) return next;
	if (JSON.stringify(next.model) !== JSON.stringify(before.model) || next.thinking !== before.thinking)
		await publish(config.pool, { topic: topics.botWork(botId) });
	// A power turned off takes its tools from the next request.
	if (next.computerAccess !== before.computerAccess || next.approvals !== before.approvals)
		await publish(config.pool, { topic: topics.botTools(botId) });
	await appendAccountEvent(config.pool, accountId, {
		kind: "bot",
		bot: await database.account(accountId, (sql) => botEntity(sql, accountId, botId)),
	});
	return next;
}
