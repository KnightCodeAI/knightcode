// bots-api's entry point: composes from the environment, serves the app on $PORT, and on SIGTERM or SIGINT stops
// taking requests, finishes the ones in flight and closes its connections.
import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { composeApi } from "./composition.ts";

const composition = await composeApi(process.env);
const app = createApp({ pool: composition.database.pool, expectedMigrations: composition.expectedMigrations });
const server = serve({ fetch: app.fetch, port: composition.port, hostname: "0.0.0.0" }, (info) => {
	console.info(`bots-api listening on :${info.port}`);
});

// One no-op job per start: a job this process adds runs in bots-worker, through Postgres alone.
await composition.jobs
	.add("no-op", { note: `bots-api started at ${new Date().toISOString()}` }, { jobKey: "no-op:bots-api-start" })
	.catch((error: unknown) => console.error("could not add the start-up job", error));

let stopping = false;
async function shutdown(signal: string): Promise<void> {
	if (stopping) return;
	stopping = true;
	console.info(`bots-api: ${signal}, draining`);
	await new Promise<void>((resolve) => server.close(() => resolve()));
	await composition.close();
	process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
