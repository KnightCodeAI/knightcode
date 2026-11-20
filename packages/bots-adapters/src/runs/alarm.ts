// A bot's alarm as one job: the earliest of its harness's sleep, a recovery heartbeat while it works, and its other
// deadlines (routines arrive in phase 3). Replaced on every change, so one job per bot, earliest wins; removed when
// nothing is due. The worker's handler wakes the bot, which resumes due work and re-arms.
import type { Wake } from "@knightcode/durable";
import { jobKeys } from "@knightcode/bots-ports";
import type { JobAdder } from "../providers/jobs/graphile/index.ts";

/** How often a working bot's alarm fires as a recovery heartbeat: a process that dies mid-run is noticed this soon. */
export const HEARTBEAT_MS = 60_000;

/** When the alarm should fire: the earliest deadline, or nothing. `deadlines` are the bot's other due times. */
export function nextAlarm(
	wake: Wake,
	deadlines: readonly number[],
	now: number,
	heartbeatMs = HEARTBEAT_MS,
): number | undefined {
	const times = [...deadlines, ...(wake.at === undefined ? [] : [wake.at])];
	if (wake.active) times.push(now + heartbeatMs);
	return times.length ? Math.min(...times) : undefined;
}

/** Arms (or removes) the bot's alarm job for `wake`. */
export async function armBotAlarm(
	jobs: Pick<JobAdder, "add" | "remove">,
	bot: { botId: string; accountId: string },
	wake: Wake,
	deadlines: readonly number[] = [],
	now = Date.now(),
): Promise<void> {
	const at = nextAlarm(wake, deadlines, now);
	const jobKey = jobKeys.botAlarm(bot.botId);
	if (at === undefined) await jobs.remove(jobKey);
	else await jobs.add("bot-alarm", { botId: bot.botId, accountId: bot.accountId }, { jobKey, runAt: new Date(at) });
}
