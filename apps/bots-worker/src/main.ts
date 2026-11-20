// bots-worker's entry point: starts the job runner and the health endpoint, and on SIGTERM or SIGINT stops taking
// jobs, lets the running ones finish and exits.
import { serve } from "@hono/node-server";
import { startWorker } from "@knightcode/bots-adapters/providers/jobs/graphile";
import { loginIsBound, UNBOUND_LOGIN_WARNING } from "@knightcode/bots-db";
import pg from "pg";
import { composeWorker } from "./composition.ts";
import { createHealthApp } from "./health.ts";
import { jobHandlers } from "./jobs.ts";

const composition = composeWorker(process.env);
const probe = new pg.Pool({ connectionString: composition.connectionString, max: 1 });
if (!(await loginIsBound(probe).catch(() => true))) console.warn(`WARNING: ${UNBOUND_LOGIN_WARNING}`);
await probe.end();
const counts: Record<string, number> = {};
let running = false;

const runner = await startWorker({
	connectionString: composition.connectionString,
	concurrency: composition.concurrency,
	handlers: jobHandlers({ ran: (name) => void (counts[name] = (counts[name] ?? 0) + 1) }),
});
running = true;
void runner.promise.then(
	() => (running = false),
	(error: unknown) => {
		running = false;
		console.error("job runner stopped", error);
		process.exitCode = 1;
	},
);

const health = serve(
	{ fetch: createHealthApp({ running: () => running, jobsRun: () => ({ ...counts }) }).fetch, port: composition.healthPort, hostname: "0.0.0.0" },
	(info) => console.info(`bots-worker health on :${info.port}`),
);

let stopping = false;
async function shutdown(signal: string): Promise<void> {
	if (stopping) return;
	stopping = true;
	console.info(`bots-worker: ${signal}, draining`);
	// Stops claiming new jobs and waits for the running ones.
	await runner.stop(signal);
	await new Promise<void>((resolve) => health.close(() => resolve()));
	process.exit(process.exitCode ?? 0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
