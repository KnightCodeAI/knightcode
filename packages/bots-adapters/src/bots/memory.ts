// A bot's memory on Node (spec section 6), in the process that holds the bot: its memory tools and the prompt sections
// for shared memory and its own notes, recall just before the owner's message is submitted, and after a run what it
// learned (unless it saved notes itself) and the daily consolidation. The helper model is the bot's own, as on the
// Worker until settings carry a memory model. Copied from the Worker's BotObject (#helper, the recall in submit,
// #afterRun's #learnFromRun) and tools/catalog.ts (the memory tools and sections).
import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import { readDoc } from "@knightcode/bots-core/account";
import { accountBotIds, accountModels, botModel, type ModelsConfig } from "@knightcode/bots-core/bots";
import {
	countRun,
	dream,
	extractAfterRun,
	type Helper,
	HistoryIndex,
	historyTools,
	memoryText,
	memoryTools,
	modelHelper,
	type NoteCheck,
	NotesStore,
	OpenWork,
	recallNotes,
	redactSecrets,
	sharedText,
} from "@knightcode/bots-core/memory";
import { meta, setMeta } from "@knightcode/bots-core/bots";
import { ROUTINE_RUN_ENTRY } from "@knightcode/bots-core/threads";
import { accountCredentials } from "@knightcode/bots-core/vault";
import type { Database } from "@knightcode/bots-ports";
import type { Note } from "@knightcode/bots-protocol";
import {
	AssistantEntry,
	type Conversation,
	type EntryId,
	ToolResultEntry,
	type ToolRegistration,
	UserEntry,
} from "@knightcode/durable";
import type { RunningBot } from "../runs/runner.ts";
import type { BotInput } from "../runs/wake.ts";

const context = BACKGROUND_CONTEXT;

/** What the memory work runs on: the account's models (the helper is the bot's own model) and the vault key. */
export interface BotMemoryConfig {
	database: Database;
	models: ModelsConfig;
	kek: CryptoKey;
}

/** The account's shared memory document. */
export const SHARED_MEMORY = "shared-memory";
export type SharedMemory = { notes: Note[]; summary: string };
export const emptyShared = (): SharedMemory => ({ notes: [], summary: "" });

/** The bot's memory for its extension: its tools, and what the prompt shows of shared memory and its own. */
export function memoryAgent(
	config: BotMemoryConfig,
	accountId: string,
	botId: string,
	conversation: () => Promise<Conversation>,
	outside: () => Promise<boolean>,
	checkNote?: NoteCheck,
): {
	tools: ToolRegistration[];
	memory: { shared(): Promise<string | undefined>; own(): Promise<string | undefined> };
} {
	const { database } = config;
	return {
		tools: [
			...memoryTools({ database, accountId, botId, outside, ...(checkNote ? { checkNote } : {}) }),
			...(historyTools(new HistoryIndex(database, accountId, botId, conversation)) as ToolRegistration[]),
		],
		memory: {
			shared: () =>
				database.account(accountId, async (sql) =>
					sharedText((await readDoc(sql, accountId, SHARED_MEMORY, emptyShared)).notes),
				),
			own: () =>
				database.account(accountId, (sql) =>
					memoryText(new NotesStore(sql, accountId, botId), new OpenWork(sql, accountId, botId)),
				),
		},
	};
}

/** The bot's own model as a helper (memory, drafting a taught skill); undefined when it has none. */
export async function helperOf(config: BotMemoryConfig, accountId: string, botId: string): Promise<Helper | undefined> {
	const model = await config.database.account(accountId, (sql) => botModel(sql, botId));
	return model
		? modelHelper(accountModels(config.models, accountCredentials(config.database, config.kek, accountId)), model)
		: undefined;
}

/** A helper for work outside any bot's run, on the model of the account's first bot that has one. */
export async function accountHelper(config: BotMemoryConfig, accountId: string): Promise<Helper | undefined> {
	const model = await config.database.account(accountId, async (sql) => {
		for (const botId of await accountBotIds(sql)) {
			const found = await botModel(sql, botId);
			if (found) return found;
		}
		return undefined;
	});
	return model
		? modelHelper(accountModels(config.models, accountCredentials(config.database, config.kek, accountId)), model)
		: undefined;
}

/** Recall before the owner's message: the notes it needs join the transcript ahead of it. A failure never stops it. */
export async function recallBeforeInput(
	config: BotMemoryConfig,
	bot: RunningBot,
	input: Extract<BotInput, { content: unknown }>,
): Promise<void> {
	if (!input.recall) return;
	try {
		const helper = await helperOf(config, bot.accountId, bot.botId);
		await recallNotes({
			database: config.database,
			accountId: bot.accountId,
			botId: bot.botId,
			root: await bot.harness.root(context),
			message: input.recall,
			requestId: input.requestId,
			...(helper ? { helper } : {}),
		});
	} catch (error) {
		console.error(`bot ${bot.botId}: recall`, error);
	}
}

/**
 * After a run: memory saves what it learned (unless the run saved notes itself), and consolidation runs once a day
 * after enough runs. The entries already read are tracked in `bot_meta`, so each run is handled once, even across
 * restarts and processes.
 */
export async function learnFromRun(
	config: BotMemoryConfig,
	bot: RunningBot,
	outside: boolean,
	check?: NoteCheck,
): Promise<void> {
	const { database } = config;
	const { accountId, botId } = bot;
	const helper = await helperOf(config, accountId, botId);
	if (!helper) return;
	const root = await bot.harness.root(context);
	const through = Number((await database.account(accountId, (sql) => meta(sql, botId, "extracted_through"))) ?? -1);
	const page = await root.entries(
		{ minEntryId: (through + 1) as EntryId, order: "ascending" },
		500,
		undefined,
		context,
	);
	if (page.items.length === 0) return;
	let wroteNotes = false;
	const lines: string[] = [];
	for (const entry of page.items) {
		const message = entry.model?.[0] as { content?: unknown } | undefined;
		const content = Array.isArray(message?.content)
			? (message.content as { type: string; text?: string; name?: string }[])
			: [];
		if (AssistantEntry.is(entry) && content.some((block) => block.type === "toolCall" && block.name === "save_note"))
			wroteNotes = true;
		const text =
			typeof message?.content === "string"
				? message.content
				: content
						.filter((block) => block.type === "text")
						.map((block) => block.text)
						.join("");
		if (!text) continue;
		const who =
			UserEntry.is(entry) || entry.kind === ROUTINE_RUN_ENTRY
				? "user"
				: AssistantEntry.is(entry)
					? "assistant"
					: ToolResultEntry.is(entry)
						? "tool"
						: undefined;
		if (who) lines.push(`${who}: ${redactSecrets(text).slice(0, 4_000)}`);
	}
	// The helper call runs outside a transaction; the notes it returns are written in one.
	const transcript = lines.join("\n");
	const existing = await database.account(accountId, (sql) => new NotesStore(sql, accountId, botId).indexText());
	await extractAfterRun({
		notes: {
			indexText: async () => existing,
			write: (note, at) => database.account(accountId, (sql) => new NotesStore(sql, accountId, botId).write(note, at)),
		},
		helper,
		transcript,
		wroteNotes,
		outside,
		...(check ? { check } : {}),
	});
	await database.account(accountId, async (sql) => {
		await setMeta(sql, accountId, botId, "extracted_through", String(Number(page.items.at(-1)!.id)));
		await countRun(sql, accountId, botId);
	});
	await dream({ database, accountId, botId, helper }, { minHours: 24, minRuns: 5 });
}
