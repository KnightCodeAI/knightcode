// The stuck guard (spec section 16): a run that sits still, with no answer from the model for a while (a hung tool, a
// page that never loads), is reported in the chat at 15 minutes and stopped at 45, so it does not hold the computer and
// the bot for hours. The holder stores when the model last answered (`progress_at`); the bot's alarm job, which fires
// every minute while the bot works, looks at it from any process and stops the run with a queued stop input. Copied
// from the Worker's BotObject (#progressed, #checkStuck).
import { meta, SettingsStore, setMeta } from "@knightcode/bots-core/bots";
import { addHostEntry } from "@knightcode/bots-core/threads";
import { publish, topics } from "@knightcode/bots-db";
import { queueInput } from "../runs/wake.ts";
import { cardsChanged } from "./actions.ts";
import { type BotInboxConfig, notifyOwner } from "./inbox.ts";

/** How long a run may go without an answer from the model before the owner is told, and before it is stopped. */
export const STUCK_REMIND_MS = 15 * 60_000;
export const STUCK_STOP_MS = 45 * 60_000;

const minutes = (ms: number) => {
	const count = Math.max(1, Math.round(ms / 60_000));
	return `${count} ${count === 1 ? "minute" : "minutes"}`;
};

/** Looks at a working bot's quiet time: says so once at the reminder, stops the run at the limit. */
export async function checkStuck(
	config: BotInboxConfig,
	accountId: string,
	botId: string,
	now = Date.now(),
): Promise<void> {
	const outcome = await config.database.account(accountId, async (sql) => {
		if ((await meta(sql, botId, "status")) !== "working") return undefined;
		const seen = Number((await meta(sql, botId, "progress_at")) ?? 0);
		// A run with no answer yet starts its count now.
		if (!seen) return void (await setMeta(sql, accountId, botId, "progress_at", String(now)));
		const quiet = now - seen;
		const name = (await new SettingsStore(sql, accountId, botId).read()).name;
		const say = (text: string) =>
			addHostEntry(sql, accountId, botId, { kind: "event", id: `event-${crypto.randomUUID()}`, text, createdAt: now });
		if (quiet >= STUCK_STOP_MS) {
			await say(`Stopped: ${name} made no progress for ${minutes(quiet)}. Send a message to carry on.`);
			await queueInput(sql, accountId, botId, { kind: "stop", requestId: `stuck:${crypto.randomUUID()}` });
			// Counted again from the next answer, should the stop not take.
			await setMeta(sql, accountId, botId, "progress_at", String(now));
			return { kind: "stopped" as const, name };
		}
		if (quiet < STUCK_REMIND_MS || (await meta(sql, botId, "stuck_reminded"))) return undefined;
		await setMeta(sql, accountId, botId, "stuck_reminded", "1");
		await say(
			`${name} has made no progress for ${minutes(quiet)}. It is stopped at ${minutes(STUCK_STOP_MS)}; you can stop it now.`,
		);
		return { kind: "reminded" as const };
	});
	if (!outcome) return;
	await cardsChanged(config.pool, botId);
	if (outcome.kind === "reminded") return;
	// The process holding the bot takes the stop.
	await publish(config.pool, { topic: topics.botWork(botId) });
	await notifyOwner(config, accountId, botId, "input", `${outcome.name} stopped after making no progress.`);
}
