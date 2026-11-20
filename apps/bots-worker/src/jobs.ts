// The job handlers. The bot alarm wakes the bot, which resumes due work and re-arms its alarm from its harness.
import type { BotRunner } from "@knightcode/bots-adapters";
import type { JobHandlers } from "@knightcode/bots-adapters/providers/jobs/graphile";

/** What the handlers report to, so `/healthz` and tests can see that jobs ran. */
export interface JobRecord {
	ran(name: string): void;
}

/** One handler per job name. */
export function jobHandlers(record: JobRecord, runner: Pick<BotRunner, "wake">): JobHandlers {
	return {
		"no-op": async ({ note }) => {
			console.info(`no-op job: ${note}`);
			record.ran("no-op");
		},
		"bot-alarm": async ({ botId, accountId }) => {
			// Running here or elsewhere, the bot's holder resumes it: opening resumes due work, and a harness already open
			// was resumed when it opened. Either way the holder re-arms the alarm from its wake.
			await runner.wake(botId, accountId, async (bot) => bot.harness.resume());
			record.ran("bot-alarm");
		},
	};
}
