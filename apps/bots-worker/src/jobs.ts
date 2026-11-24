// The job handlers. The bot alarm fires the bot's due routines and retries, stops a run that sits still and a coding
// run past its two hours, wakes the bot (which resumes due work) and arms the alarm again for what comes next. The backup delivery delivers an approved
// action whose direct delivery was lost, and comes back while it may still be sent.
// The plugin index reads the official marketplaces once a day; a connector revoke the provider did not answer is tried
// again until it goes through, and so are app events the provider did not register or remove. The bank renewal pays
// the account's bank links that are due and arms itself for the next; a computer's alarm settles its time, sleeps it
// when idle and arms the next. A bot's nudges heartbeat runs its automatic preparation and arms its next.
import {
	type BotActionsConfig,
	type BotRoutinesConfig,
	type BotRunner,
	armBankRenewal,
	checkCoding,
	checkStuck,
	type BotComputersConfig,
	type BotNudgesConfig,
	computerAlarm,
	DELIVERY_BACKUP_MS,
	fireDue,
	flushPushes,
	gateContext,
	rearmBot,
	runNudges,
} from "@knightcode/bots-adapters";
import type { JobHandlers } from "@knightcode/bots-adapters/providers/jobs/graphile";
import { getAction } from "@knightcode/bots-core/actions";
import { deliverAction } from "@knightcode/bots-core/approvals";
import { type AccountConnectors, indexPlugins, REVOKE_RETRY_MS } from "@knightcode/bots-core/connectors";
import { isDeleted } from "@knightcode/bots-core/auth";
import { type FinanceConfig, renewBankLinks } from "@knightcode/bots-core/payments";
import { jobKeys } from "@knightcode/bots-ports";

/** The recurring jobs (graphile's crontab): the plugin index at the Worker's cron time. */
export const CRONTAB = "17 4 * * * plugin-index";

/** What the handlers report to, so `/healthz` and tests can see that jobs ran. */
export interface JobRecord {
	ran(name: string): void;
}

/** What the connector jobs run on. */
export interface ConnectorJobs {
	connectors(accountId: string): AccountConnectors;
	/** Fetches for the plugin index (the global fetch in production; a fake in tests). */
	fetch?: typeof fetch;
}

/**
 * One handler per job name. `actions` is what the backup delivery runs on, `connectors` the connector jobs, `routines`
 * the bot alarm's due routines, `finance` the bank links' renewal, `computers` the computers' alarms.
 */
export function jobHandlers(
	record: JobRecord,
	runner: Pick<BotRunner, "wake">,
	actions?: BotActionsConfig,
	connectors?: ConnectorJobs,
	routines?: BotRoutinesConfig,
	finance?: FinanceConfig,
	computers?: BotComputersConfig,
	nudges?: BotNudgesConfig,
): JobHandlers {
	return {
		"no-op": async ({ note }) => {
			console.info(`no-op job: ${note}`);
			record.ran("no-op");
		},
		"bot-alarm": async ({ botId, accountId }) => {
			// Running here or elsewhere, the bot's holder resumes it: opening resumes due work, and a harness already open
			// was resumed when it opened. Either way the holder re-arms the alarm from its wake.
			// Due routines first: their inputs are committed, then taken by whichever process opens the bot.
			if (routines) await fireDue(routines, accountId, botId);
			// A working bot whose model has not answered for a while: the owner is told, then the run is stopped.
			if (actions) await checkStuck(actions, accountId, botId).catch((error: unknown) => console.error(`bot ${botId}: stuck check`, error));
			// A coding run past its two hours is stopped.
			if (actions?.coding) await checkCoding(actions.coding, accountId, botId).catch((error: unknown) => console.error(`bot ${botId}: coding check`, error));
			await runner.wake(botId, accountId, async (bot) => bot.harness.resume());
			// The next deadline, whether or not the bot's wake changed (it may run elsewhere).
			if (routines) await rearmBot(routines, accountId, botId);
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
		"plugin-index": async () => {
			if (!actions) throw new Error("plugin-index needs the database");
			// A marketplace that fails keeps its previous index; the next day tries again.
			const stored = await indexPlugins(actions.database, connectors?.fetch);
			console.info(`plugin index: ${stored} plugins`);
			record.ran("plugin-index");
		},
		"connector-revoke": async ({ accountId }) => {
			if (!actions || !connectors) throw new Error("connector-revoke needs the connectors");
			// A deleted account's connections are revoked by its deletion, which stops until the provider answers.
			if (await actions.database.system("connector revoke: deleted?", (sql) => isDeleted(sql, accountId))) return record.ran("connector-revoke");
			if (!(await connectors.connectors(accountId).revokeLeftovers()))
				await actions.jobs.add("connector-revoke", { accountId }, { jobKey: jobKeys.connectorRevoke(accountId), runAt: new Date(Date.now() + REVOKE_RETRY_MS) });
			record.ran("connector-revoke");
		},
		"app-triggers": async ({ accountId }) => {
			if (!connectors) throw new Error("app-triggers needs the connectors");
			// A failed reconcile queues this job again itself (the connectors' retryAppTriggers).
			await connectors.connectors(accountId).syncAppTriggers();
			record.ran("app-triggers");
		},
		"push-flush": async ({ accountId }) => {
			if (!actions) throw new Error("push-flush needs the actions configuration");
			// The owner's activity ran out: what their bots held goes out as one push (or waits again if they came back).
			await flushPushes(actions, accountId);
			record.ran("push-flush");
		},
		"bank-renewal": async ({ accountId }) => {
			if (!actions || !finance) throw new Error("bank-renewal needs bank data");
			// A deleted account's links were removed by its deletion.
			if (await actions.database.system("bank renewal: deleted?", (sql) => isDeleted(sql, accountId))) return record.ran("bank-renewal");
			await armBankRenewal(finance, actions.jobs, accountId, await renewBankLinks(finance, accountId));
			record.ran("bank-renewal");
		},
		nudges: async ({ botId, accountId }) => {
			if (!nudges) throw new Error("nudges needs the preparation configuration");
			// A deleted account's bots prepare nothing.
			if (await nudges.database.system("nudges: deleted?", (sql) => isDeleted(sql, accountId))) return record.ran("nudges");
			await runNudges(nudges, accountId, botId);
			record.ran("nudges");
		},
		"computer-alarm": async ({ computer }) => {
			if (!computers) throw new Error("computer-alarm needs the computers");
			await computerAlarm(computers, computer);
			record.ran("computer-alarm");
		},
	};
}

/** The tool of the action, or undefined when it is gone. */
async function getActionTool(actions: BotActionsConfig, accountId: string, actionId: string): Promise<string | undefined> {
	return (await actions.database.account(accountId, (sql) => getAction(sql, actionId)))?.intent.tool;
}
