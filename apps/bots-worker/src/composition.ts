// The one place bots-worker reads the environment and picks its providers. Everything else receives what it needs
// from here.
import {
	armBotAlarm,
	type BotActionsConfig,
	type BotHost,
	type BotRunner,
	createBotHost,
	inputHooks,
	objectStorageFrom,
	type RunningBot,
	wakeRun,
} from "@knightcode/bots-adapters";
import { type JobAdder, openJobAdder } from "@knightcode/bots-adapters/providers/jobs/graphile";
import { modelsConfigFrom } from "@knightcode/bots-core/bots";
import { importKek } from "@knightcode/bots-core/vault";
import { databaseUrls, type Fanout, openDatabase, openFanout, scopedDatabase, type Database } from "@knightcode/bots-db";
import type { Wake } from "@knightcode/durable";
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
	/** Gives the composition the bot runner main made, for the notes it hands bots. */
	useRunner(bots: BotRunner): void;
	armAlarm(bot: RunningBot, wake: Wake): Promise<void>;
	/** Take the inputs waiting for a bot when it opens here, and new ones while it is open. */
	inputs: ReturnType<typeof inputHooks>;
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
		wakeRun(database.pool, runner.current!, accountId, botId, { requestId, content: note, whenBusy: "followUp" });
	return {
		connectionString: urls.url,
		healthPort: positive(env.WORKER_HEALTH_PORT) ?? 8081,
		concurrency: positive(env.WORKER_CONCURRENCY) ?? 4,
		pool: database.pool,
		fanout,
		jobs,
		host: createBotHost(database.pool, { models: modelsConfigFrom(env), storage, kek, fanout, jobs, tellBot }),
		actions: { pool: database.pool, database: scopedDatabase(database.pool), models: modelsConfigFrom(env), kek, jobs, tellBot },
		useRunner: (bots) => void (runner.current = bots),
		armAlarm: (bot, wake) => armBotAlarm(jobs, bot, wake),
		inputs: inputHooks(database.pool, fanout),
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
