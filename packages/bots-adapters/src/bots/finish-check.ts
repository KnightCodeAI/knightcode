// The finish check after a run (see bots-core threads/finish-check.ts): when a task the owner gave ends with an
// answer, the bot's model looks again; work left is sent back to the bot as a note for the model, and the chat says so
// in a line. Only the owner's own requests are checked (not a routine's run, another bot's message or a room's), only
// a run that ended by itself (not stopped, not failed), and only while the bot read no other people's text in it.
import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import { isOutside } from "@knightcode/bots-core/approvals";
import { meta, SettingsStore, setMeta } from "@knightcode/bots-core/bots";
import {
	addHostEntry,
	continueNote,
	FINISH_CHECK_MAX,
	FINISH_CHECK_SYSTEM,
	finishCheckInput,
	finishEventText,
	messageSource,
	parseFinishVerdict,
	ROUTINE_RUN_ENTRY,
	worthChecking,
} from "@knightcode/bots-core/threads";
import type { Database } from "@knightcode/bots-ports";
import { UserEntry } from "@knightcode/durable";
import type pg from "pg";
import type { BotRunner, RunningBot } from "../runs/runner.ts";
import { wakeRun } from "../runs/wake.ts";
import { cardsChanged, OTHERS_KEY } from "./actions.ts";
import { type BotMemoryConfig, helperOf } from "./memory.ts";

const context = BACKGROUND_CONTEXT;

/** Where the count of times a request was sent on is kept. */
const COUNT_KEY = "finish_check";

export interface FinishCheckConfig extends BotMemoryConfig {
	pool: pg.Pool;
	runner: () => BotRunner;
}

/** The run that just ended, as the host saw it. */
export interface EndedRun {
	/** The bot's last answer; undefined when it said nothing (a card it asked, a quiet run). */
	reply: string | undefined;
	/** Its tool steps (`stepLines`). */
	steps: readonly string[];
	/** How its last model response ended: only "stop" is a run that ended by itself. */
	stopReason: string | undefined;
}

const textOf = (content: unknown) =>
	typeof content === "string"
		? content
		: Array.isArray(content)
			? (content as { type?: string; text?: string }[])
					.filter((block) => block.type === "text")
					.map((block) => block.text ?? "")
					.join("\n")
			: "";

/** The owner's request the run answered: the latest user message that is not a note for the model. */
async function ownerRequest(bot: RunningBot): Promise<{ id: string; text: string } | undefined> {
	const root = await bot.harness.root(context);
	const page = await root.entries({ order: "descending" }, 60, undefined, context);
	for (const entry of page.items) {
		// A routine's run is not the owner's request.
		if (entry.kind === ROUTINE_RUN_ENTRY) return undefined;
		if (entry.kind !== UserEntry.kind) continue;
		const text = textOf((entry.model?.[0] as { content?: unknown } | undefined)?.content);
		const source = messageSource(text);
		if (source === "note") continue;
		return source === "owner" ? { id: String(entry.id), text } : undefined;
	}
	return undefined;
}

/**
 * Checks the ended run and sends the bot on when work is left; true when it did. Errors are the caller's to log: a
 * failed check leaves the run as it ended.
 */
export async function checkFinished(config: FinishCheckConfig, bot: RunningBot, run: EndedRun): Promise<boolean> {
	const { database } = config;
	const { accountId, botId } = bot;
	if (!run.reply?.trim() || run.stopReason !== "stop") return false;
	const state = await database.account(accountId, async (sql) => ({
		on: (await new SettingsStore(sql, accountId, botId).read()).finishCheck !== false,
		others: await isOutside(sql, botId, OTHERS_KEY),
		// The owner wrote again, or something else is queued: that is the next run, not this one carried on.
		queued: Number(
			(await sql.query<{ count: string }>("SELECT count(*) AS count FROM bot_inputs WHERE bot_id = $1", [botId]))
				.rows[0]?.count ?? 0,
		),
		count: JSON.parse((await meta(sql, botId, COUNT_KEY)) || "null") as { entry: string; count: number } | null,
	}));
	if (!state.on || state.others || state.queued > 0) return false;
	const request = await ownerRequest(bot);
	if (!request || !worthChecking(request.text)) return false;
	const count = state.count?.entry === request.id ? state.count.count : 0;
	if (count >= FINISH_CHECK_MAX) return false;
	const helper = await helperOf(config, accountId, botId);
	if (!helper) return false;
	const verdict = parseFinishVerdict(
		await helper(FINISH_CHECK_SYSTEM, finishCheckInput({ request: request.text, steps: run.steps, answer: run.reply })),
	);
	if (verdict?.verdict !== "continue") return false;
	const now = Date.now();
	await database.account(accountId, async (sql) => {
		await setMeta(sql, accountId, botId, COUNT_KEY, JSON.stringify({ entry: request.id, count: count + 1 }));
		await addHostEntry(sql, accountId, botId, {
			kind: "event",
			id: `event-finish-${crypto.randomUUID()}`,
			text: finishEventText(verdict.missing),
			createdAt: now,
		});
	});
	await cardsChanged(config.pool, botId);
	await wakeRun(config.pool, config.runner(), accountId, botId, {
		// Request ids are unique across every bot: the entry id is only its own chat's.
		requestId: `finish:${botId}:${request.id}:${count + 1}`,
		content: continueNote(verdict.missing),
		whenBusy: "followUp",
	});
	return true;
}
