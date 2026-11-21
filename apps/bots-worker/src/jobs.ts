// The job handlers. The bot alarm wakes the bot, which resumes due work and re-arms its alarm from its harness. The
// backup delivery delivers an approved action whose direct delivery was lost, and comes back while it may still be sent.
import { type BotActionsConfig, type BotRunner, DELIVERY_BACKUP_MS, gateContext } from "@knightcode/bots-adapters";
import type { JobHandlers } from "@knightcode/bots-adapters/providers/jobs/graphile";
import { getAction } from "@knightcode/bots-core/actions";
import { deliverAction } from "@knightcode/bots-core/approvals";
import { jobKeys } from "@knightcode/bots-ports";

/** What the handlers report to, so `/healthz` and tests can see that jobs ran. */
export interface JobRecord {
	ran(name: string): void;
}

/** One handler per job name. `actions` is what the backup delivery runs on. */
export function jobHandlers(record: JobRecord, runner: Pick<BotRunner, "wake">, actions?: BotActionsConfig): JobHandlers {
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
		"action-delivery": async ({ botId, accountId, actionId }) => {
			if (!actions) throw new Error("action-delivery needs the actions configuration");
			// A delivery that settles removes its own job; one that may still be sent (a definite failure that may pass, an
			// unknown outcome an adapter can resolve) is tried again later, never one a `neither` adapter left unknown.
			const context = gateContext(actions, accountId, botId);
			const state = await deliverAction(context, actionId);
			const kind = context.adapterFor((await getActionTool(actions, accountId, actionId)) ?? "")?.kind;
			if (state === "pending" || (state === "unknown" && kind !== undefined && kind !== "neither"))
				await actions.jobs.add("action-delivery", { botId, accountId, actionId }, { jobKey: jobKeys.actionDelivery(botId, actionId), runAt: new Date(Date.now() + DELIVERY_BACKUP_MS) });
			record.ran("action-delivery");
		},
	};
}

/** The tool of the action, or undefined when it is gone. */
async function getActionTool(actions: BotActionsConfig, accountId: string, actionId: string): Promise<string | undefined> {
	return (await actions.database.account(accountId, (sql) => getAction(sql, actionId)))?.intent.tool;
}
