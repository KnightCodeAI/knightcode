// Pausing a bot: what it is doing stops, as Stop does, and nothing new starts until it is resumed; everything is kept.
// One path for the app's Pause and Resume and for /pause and /resume sent from a chat app.
import { setBotFlags } from "@knightcode/bots-core/bots";
import { addHostEntry } from "@knightcode/bots-core/threads";
import { appendAccountEvent } from "@knightcode/bots-db";
import type { Bot } from "@knightcode/bots-protocol";
import type { Database } from "@knightcode/bots-ports";
import type pg from "pg";
import type { BotRunner } from "../runs/runner.ts";
import { wakeBot, wakeRun } from "../runs/wake.ts";

/** Pauses or resumes the bot: the chat says so, its run stops (or what waited is taken now), and the bot list hears. */
export async function setPaused(
	pool: pg.Pool,
	database: Database,
	runner: BotRunner,
	accountId: string,
	botId: string,
	paused: boolean,
): Promise<Bot> {
	const bot = await database.account(accountId, async (sql) => {
		const next = await setBotFlags(sql, accountId, botId, { paused });
		await addHostEntry(sql, accountId, botId, {
			kind: "event",
			id: `paused-${botId}`,
			text: paused ? `You paused ${next.name}. Nothing new starts until you resume it.` : `You resumed ${next.name}.`,
			createdAt: Date.now(),
		});
		return next;
	});
	// Resumed, what waited while it was paused is taken now, oldest first.
	if (paused) await wakeRun(pool, runner, accountId, botId, { kind: "stop", requestId: crypto.randomUUID() });
	else await wakeBot(pool, runner, accountId, botId);
	await appendAccountEvent(pool, accountId, { kind: "bot", bot });
	return bot;
}
