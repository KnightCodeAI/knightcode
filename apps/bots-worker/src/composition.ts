// The one place bots-worker reads the environment and picks its providers. Everything else receives what it needs
// from here.
import {
	accountConnectors,
	type BotActionsConfig,
	type BotHost,
	type BotComputersConfig,
	type BotPaymentsConfig,
	computerProviders,
	computerSettingsFrom,
	type BotRunner,
	type CodingStartConfig,
	type BotNudgesConfig,
	type BotRoutinesConfig,
	channelSettingsFrom,
	connectorSettingsFrom,
	eventSettingsFrom,
	createBotHost,
	createDesktopRelay,
	inputHooks,
	objectStorageFrom,
	openChannels,
	pushKeysFrom,
	wakeRun,
	meetingSettingsFrom,
} from "@knightcode/bots-adapters";
import { type JobAdder, openJobAdder } from "@knightcode/bots-adapters/providers/jobs/graphile";
import { plaidFrom } from "@knightcode/bots-adapters/providers/finance/plaid";
import { stripeSettingsFrom } from "@knightcode/bots-adapters/providers/payment-wallet/stripe";
import type { FinanceConfig } from "@knightcode/bots-core/payments";
import { modelsConfigFrom } from "@knightcode/bots-core/bots";
import { type AccountConnectors, type ConnectorsConfig, REVOKE_RETRY_MS } from "@knightcode/bots-core/connectors";
import { jobKeys } from "@knightcode/bots-ports";
import { importKek } from "@knightcode/bots-core/vault";
import { databaseUrls, type Fanout, openDatabase, openFanout, scopedDatabase, type Database } from "@knightcode/bots-db";
import type pg from "pg";

/** What the worker runs on. */
export interface WorkerComposition {
	connectionString: string;
	healthPort: number;
	concurrency: number;
	pool: pg.Pool;
	fanout: Fanout;
	jobs: JobAdder;
	/** What a bot's harness opens with and what runs beside it: the same host as bots-api's. */
	host: BotHost;
	/** What delivering a bot's approved actions runs on (the backup delivery job). */
	actions: BotActionsConfig;
	/** An account's connectors, for the connector jobs. */
	connectors(accountId: string): AccountConnectors;
	/** Gives the composition the bot runner main made, for the notes it hands bots. */
	useRunner(bots: BotRunner): void;
	/** Take the inputs waiting for a bot when it opens here, and new ones while it is open. */
	inputs: ReturnType<typeof inputHooks>;
	/** Firing routines: the alarm job fires the due ones. */
	routines: BotRoutinesConfig;
	/** Bank data, for the bank links' renewal; undefined when it is not set up. */
	finance?: FinanceConfig;
	/** The computers, for their alarms. */
	computers: BotComputersConfig;
	/** Automatic preparation, for each bot's nudges heartbeat. */
	nudges: BotNudgesConfig;
	close(): Promise<void>;
}

/** Builds the worker's dependencies from `env` (`process.env` in main). */
export async function composeWorker(env: Readonly<Record<string, string | undefined>>): Promise<WorkerComposition> {
	const urls = databaseUrls(env);
	const encryptionKey = env.ENCRYPTION_KEY?.trim();
	if (!encryptionKey) throw new Error("ENCRYPTION_KEY is not set (32 random bytes, base64)");
	const kek = await importKek(encryptionKey);
	const storage = objectStorageFrom(env);
	const database: Database = openDatabase(urls.url, { applicationName: "bots-worker", poolMax: positive(env.DB_POOL_MAX) ?? 8 });
	const fanout = await openFanout({ connectionString: urls.url });
	const jobs = await openJobAdder(urls.url);
	// The bot runner main makes; a note for a bot (an allowed action that failed) wakes it through that runner.
	const runner: { current?: BotRunner } = {};
	const tellBot = (accountId: string, botId: string, note: string, requestId: string) =>
		wakeRun(database.pool, runner.current!, accountId, botId, { requestId, content: note, whenBusy: "followUp", afterCard: true });
	const appOrigin = env.APP_ORIGIN?.trim() || "https://bots.knightcode.dev";
	const scoped = scopedDatabase(database.pool);
	// The worker only sends on the channels (a bot's answers, its mail); Slack's install, which the session secret
	// signs, runs in bots-api.
	const channelSettings = channelSettingsFrom(env);
	const channels = openChannels(channelSettings, { database: scoped, kek, sessionSecret: env.SESSION_SECRET?.trim() ?? "", appOrigin });
	const botChannels = { senders: channels.senders, appOrigin, mailDomain: channelSettings.mailDomain };
	const { sandboxOrigin: _sandbox, panelAncestors: _ancestors, ...edges } = connectorSettingsFrom(env, appOrigin);
	const connectorConfig = {
		...edges,
		appOrigin,
		// A revoke the provider did not answer is tried again by the connector-revoke job, until it goes through.
		retryRevokes: (accountId: string) =>
			jobs.add("connector-revoke", { accountId }, { jobKey: jobKeys.connectorRevoke(accountId), runAt: new Date(Date.now() + REVOKE_RETRY_MS) }),
		retryAppTriggers: (accountId: string) =>
			jobs.add("app-triggers", { accountId }, { jobKey: jobKeys.appTriggers(accountId), runAt: new Date(Date.now() + REVOKE_RETRY_MS) }),
	};
	const events = eventSettingsFrom(env);
	const push = pushKeysFrom(env);
	const connectors: ConnectorsConfig = { ...connectorConfig, database: scoped, storage };
	const bank = plaidFrom(env);
	const computerSettings = computerSettingsFrom(env);
	// A run here reaches the owner's desktop app through the relay; its socket is held by a bots-api process.
	const desktop = createDesktopRelay(database.pool, fanout);
	const computers: BotComputersConfig = {
		pool: database.pool,
		database: scoped,
		jobs,
		storage,
		kek,
		// Screens are served by bots-api; the worker never issues one.
		provider: computerProviders(computerSettings, scoped),
		home: { pool: database.pool, database: scoped, kek, models: modelsConfigFrom(env), relay: desktop },
		...(computerSettings.idleMs ? { idleMs: computerSettings.idleMs } : {}),
	};
	const payments: BotPaymentsConfig = { stripe: stripeSettingsFrom(env), ...(bank ? { bank } : {}), appOrigin };
	// Coding runs: a bot run here may start one, and the bot's alarm here stops one past its two hours. Without the session
	// secret no run token can be signed, so none starts.
	const sessionSecret = env.SESSION_SECRET?.trim();
	const coding: CodingStartConfig | undefined = sessionSecret
		? { pool: database.pool, database: scoped, kek, runner: () => runner.current!, ...(events.githubApp ? { githubApp: events.githubApp } : {}), computers, sessionSecret, appOrigin, mailDomain: channelSettings.mailDomain }
		: undefined;
	const host = createBotHost(database.pool, { desktop, models: modelsConfigFrom(env), storage, kek, fanout, jobs, tellBot, connectors: connectorConfig, channels: botChannels, runner: () => runner.current!, ...(events.githubApp ? { githubApp: events.githubApp } : {}), ...(push ? { push } : {}), payments, computers, ...(coding ? { coding } : {}), ...(env.EXA_API_KEY?.trim() ? { searchKey: env.EXA_API_KEY.trim() } : {}), meetings: meetingSettingsFrom(env) });
	return {
		host,
		connectionString: urls.url,
		healthPort: positive(env.WORKER_HEALTH_PORT) ?? 8081,
		concurrency: positive(env.WORKER_CONCURRENCY) ?? 4,
		pool: database.pool,
		fanout,
		jobs,
		actions: { pool: database.pool, database: scoped, models: modelsConfigFrom(env), kek, jobs, tellBot, connectors, channels: botChannels, harnessOf: (botId) => runner.current?.held(botId)?.harness, ...(events.githubApp ? { githubApp: events.githubApp } : {}), ...(push ? { push } : {}), payments, ...(coding ? { coding } : {}), meetings: meetingSettingsFrom(env) },
		routines: { pool: database.pool, database: scoped, runner: () => runner.current!, jobs, ...(push ? { push } : {}) },
		connectors: (accountId) => accountConnectors(connectors, kek, accountId),
		...(bank ? { finance: { database: scoped, kek, bank } } : {}),
		computers,
		nudges: { pool: database.pool, database: scoped, models: modelsConfigFrom(env), kek, jobs, runner: () => runner.current!, connectors, ...(push ? { push } : {}) },
		useRunner: (bots) => void (runner.current = bots),
		inputs: inputHooks(database.pool, fanout, host.inputHooks),
		async close() {
			await jobs.close();
			await fanout.close();
			await database.close();
		},
	};
}


function positive(value: string | undefined): number | undefined {
	if (value === undefined || value.trim() === "") return undefined;
	const number = Number(value);
	if (!Number.isInteger(number) || number <= 0) throw new Error(`expected a positive whole number, got "${value}"`);
	return number;
}
