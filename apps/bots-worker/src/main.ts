// bots-worker's entry point: starts the job runner, the bot runner, the recovery scan and the health endpoint. On
// SIGTERM or SIGINT it stops claiming jobs and bots, lets running jobs and the current step of each bot finish, closes
// the bots (releasing their leases) and exits.
import { serve } from "@hono/node-server";
import { armPreparedBots, createBotRunner, registerSignInFlows, startRecovery } from "@knightcode/bots-adapters";
import { startWorker } from "@knightcode/bots-adapters/providers/jobs/graphile";
import { loginIsBound, UNBOUND_LOGIN_WARNING } from "@knightcode/bots-db";
import { composeWorker } from "./composition.ts";
import { createHealthApp } from "./health.ts";
import { CRONTAB, jobHandlers } from "./jobs.ts";

registerSignInFlows();
const composition = await composeWorker(process.env);
if (!(await loginIsBound(composition.pool).catch(() => true))) console.warn(`WARNING: ${UNBOUND_LOGIN_WARNING}`);
const counts: Record<string, number> = {};
let running = false;

const bots = createBotRunner({
	pool: composition.pool,
	fanout: composition.fanout,
	harnessOptions: composition.host.harnessOptions,
	inputHooks: composition.host.inputHooks,
	onOpen: async (bot) => {
		await composition.host.onOpen(bot);
		await composition.inputs.onOpen(bot);
	},
	onClose: async (bot) => {
		composition.inputs.onClose(bot);
		await composition.host.onClose(bot);
	},
	// The host arms the bot's alarm from its wake and its routines' deadlines.
	onWake: (bot, wake) => composition.host.onWake(bot, wake),
});
composition.useRunner(bots);
const stopRecovery = startRecovery(composition.pool, bots);
// Every bot with preparation on has its heartbeat (one already pending keeps its time).
void armPreparedBots(composition.nudges).catch((error: unknown) => console.error("preparation sweep failed", error));

const runner = await startWorker({
	connectionString: composition.connectionString,
	concurrency: composition.concurrency,
	crontab: CRONTAB,
	handlers: jobHandlers({ ran: (name) => void (counts[name] = (counts[name] ?? 0) + 1) }, bots, composition.actions, { connectors: composition.connectors }, composition.routines, composition.finance, composition.computers, composition.nudges),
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
	stopRecovery();
	// Stops claiming new jobs and waits for the running ones, then hands the bots back.
	await runner.stop(signal);
	await bots.drain();
	await new Promise<void>((resolve) => health.close(() => resolve()));
	await composition.close();
	process.exit(process.exitCode ?? 0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
