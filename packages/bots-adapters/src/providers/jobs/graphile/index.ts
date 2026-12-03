// The job queue on graphile-worker: the worker's runner over the registered handlers, and the adder any process uses
// to queue a job. Jobs run in the worker; adding one is a row in Postgres, so the adder needs no worker running.
import {
	type AddJobFunction,
	makeWorkerUtils,
	run,
	type Runner,
	type Task,
	type TaskList,
	type WorkerUtils,
} from "graphile-worker";
import pg from "pg";
import type { JobName, JobPayloads } from "@knightcode/bots-ports";

/** A handler per job name, given the job's payload. */
export type JobHandlers = { [N in JobName]: (payload: JobPayloads[N]) => Promise<void> };

/** How to add a job: `jobKey` keeps one pending job per key (a later add replaces it), `runAt` delays it. */
export interface AddJobOptions {
	jobKey?: string;
	runAt?: Date;
	/** Jobs in one queue run one at a time, in order. */
	queue?: string;
	/** A pending job with the same key keeps its time (only its payload is replaced); without one, this one is added. */
	keepRunAt?: boolean;
}

/** Adds and removes jobs from any process. */
export interface JobAdder {
	add<N extends JobName>(name: N, payload: JobPayloads[N], options?: AddJobOptions): Promise<void>;
	/** Removes the pending job with `jobKey`; a job already running finishes. */
	remove(jobKey: string): Promise<void>;
	close(): Promise<void>;
}

/** Opens an adder over its own small pool. */
export async function openJobAdder(connectionString: string): Promise<JobAdder> {
	const pool = ownedPool(connectionString, 2);
	const utils: WorkerUtils = await makeWorkerUtils({ pgPool: pool });
	return {
		add: (name, payload, options) => addJob(utils.addJob, name, payload, options),
		remove: async (jobKey) => {
			await utils.withPgClient((client) => client.query("SELECT graphile_worker.remove_job($1)", [jobKey]));
		},
		close: async () => {
			await utils.release();
			await pool.end();
		},
	};
}

export interface WorkerOptions {
	connectionString: string;
	handlers: JobHandlers;
	/** Jobs run at once in this process; 4 by default. */
	concurrency?: number;
	/** Recurring jobs, in graphile's crontab format (`<minute> <hour> <day> <month> <weekday> <job name>`). */
	crontab?: string;
}

/**
 * A pool graphile-worker is given rather than one it makes: on release it drops its own pool's error listener before an
 * unawaited `end()`, so a connection the server closes meanwhile (a restart, a dropped database) crashed the process.
 * This one keeps its listener, and its owner awaits `end()`.
 */
function ownedPool(connectionString: string, max: number): pg.Pool {
	const pool = new pg.Pool({ connectionString, max });
	pool.on("error", (error) => console.error("job queue pool", error.message));
	// A checked-out connection's error is raised again by its next query; unheard here, it would crash the process.
	pool.on("connect", (client) => client.on("error", () => undefined));
	return pool;
}

/** Starts the worker. It stops on `runner.stop()`, which also ends its pool; the caller owns the process's signals. */
export async function startWorker(options: WorkerOptions): Promise<Runner> {
	const taskList: TaskList = {};
	for (const [name, handler] of Object.entries(options.handlers) as [JobName, (payload: never) => Promise<void>][]) {
		const task: Task = (payload) => handler(payload as never);
		taskList[name] = task;
	}
	// graphile's own default size.
	const pool = ownedPool(options.connectionString, 10);
	const runner = await run({
		pgPool: pool,
		concurrency: options.concurrency ?? 4,
		taskList,
		...(options.crontab ? { crontab: options.crontab } : {}),
		// The worker's main handles SIGTERM and SIGINT itself, so it can drain before the runner stops.
		noHandleSignals: true,
	});
	const stop = runner.stop.bind(runner);
	runner.stop = async (...args) => {
		await stop(...args);
		await pool.end();
	};
	return runner;
}

async function addJob<N extends JobName>(
	add: AddJobFunction,
	name: N,
	payload: JobPayloads[N],
	options: AddJobOptions = {},
): Promise<void> {
	// The name is passed as a plain string: JobPayloads types the payload, not graphile-worker's global task registry.
	await add<string>(name, payload, {
		...(options.jobKey
			? { jobKey: options.jobKey, jobKeyMode: options.keepRunAt ? ("preserve_run_at" as const) : ("replace" as const) }
			: {}),
		...(options.runAt ? { runAt: options.runAt } : {}),
		...(options.queue ? { queueName: options.queue } : {}),
	});
}
export { migrateJobQueue } from "./migrate.ts";
