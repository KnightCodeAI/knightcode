// The one place bots-worker reads the environment. Everything else receives what it needs from here.
import { databaseUrls } from "@knightcode/bots-db";

/** What the worker runs on. */
export interface WorkerComposition {
	connectionString: string;
	healthPort: number;
	concurrency: number;
}

/** Reads the worker's settings from `env` (`process.env` in main). */
export function composeWorker(env: Readonly<Record<string, string | undefined>>): WorkerComposition {
	const urls = databaseUrls(env);
	return {
		connectionString: urls.url,
		healthPort: positive(env.WORKER_HEALTH_PORT) ?? 8081,
		concurrency: positive(env.WORKER_CONCURRENCY) ?? 4,
	};
}

function positive(value: string | undefined): number | undefined {
	if (value === undefined || value.trim() === "") return undefined;
	const number = Number(value);
	if (!Number.isInteger(number) || number <= 0) throw new Error(`expected a positive whole number, got "${value}"`);
	return number;
}
