// The one place bots-worker reads the environment and picks its providers. Everything else receives what it needs
// from here.
import {
	accountConnectors,
	type BotActionsConfig,
	type BotHost,
	type BotRunner,
	type BotRoutinesConfig,
	channelInputAdmitted,
	channelSettingsFrom,
	connectorSettingsFrom,
	eventSettingsFrom,
	createBotHost,
	inputHooks,
	objectStorageFrom,
	type OnAdmitted,
	openChannels,
	routineInputAdmitted,
	wakeRun,
} from "@knightcode/bots-adapters";
import { type JobAdder, openJobAdder } from "@knightcode/bots-adapters/providers/jobs/graphile";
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
	/** Each admitted input: a chat's message waits on its submission, a routine's input carries its grant. Give it to the runner. */
	onAdmitted: OnAdmitted;
	/** Firing routines: the alarm job fires the due ones. */
	routines: BotRoutinesConfig;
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
	const channels = openChannels(channelSettingsFrom(env), { database: scoped, kek, sessionSecret: env.SESSION_SECRET?.trim() ?? "", appOrigin });
	const botChannels = { senders: channels.senders, appOrigin };
	const onAdmitted: OnAdmitted = async (bot, input, id) => {
		await channelInputAdmitted(scoped, bot, input, id);
		await routineInputAdmitted(scoped, bot, input, id);
	};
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
	const connectors: ConnectorsConfig = { ...connectorConfig, database: scoped, storage };
	return {
		connectionString: urls.url,
		healthPort: positive(env.WORKER_HEALTH_PORT) ?? 8081,
		concurrency: positive(env.WORKER_CONCURRENCY) ?? 4,
		pool: database.pool,
		fanout,
		jobs,
		host: createBotHost(database.pool, { models: modelsConfigFrom(env), storage, kek, fanout, jobs, tellBot, connectors: connectorConfig, channels: botChannels, runner: () => runner.current!, ...(events.githubApp ? { githubApp: events.githubApp } : {}) }),
		actions: { pool: database.pool, database: scoped, models: modelsConfigFrom(env), kek, jobs, tellBot, connectors, channels: botChannels, harnessOf: (botId) => runner.current?.held(botId)?.harness, ...(events.githubApp ? { githubApp: events.githubApp } : {}) },
		routines: { pool: database.pool, database: scoped, runner: () => runner.current!, jobs },
		connectors: (accountId) => accountConnectors(connectors, kek, accountId),
		useRunner: (bots) => void (runner.current = bots),
		inputs: inputHooks(database.pool, fanout, onAdmitted),
		onAdmitted,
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
