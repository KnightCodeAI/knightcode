// bots-api's entry point: composes from the environment, serves the app and the sockets on $PORT, and on SIGTERM or
// SIGINT stops taking requests, closes its sockets, finishes the requests in flight and closes its connections.
import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { composeApi } from "./composition.ts";
import { SocketHub } from "./sockets/hub.ts";
import { serveSockets } from "./sockets/serve.ts";

const composition = await composeApi(process.env);
const app = createApp({ pool: composition.database.pool, expectedMigrations: composition.expectedMigrations });
const server = serve({ fetch: app.fetch, port: composition.port, hostname: "0.0.0.0" }, (info) => {
	console.info(`bots-api listening on :${info.port}`);
}) as Server;
const hub = new SocketHub(composition.fanout);
const closeSockets = serveSockets(server, {
	pool: composition.database.pool,
	hub,
	// Tickets and the bot's run arrive with the account and bots topics in phase 3a: until then no ticket is valid.
	verifyTicket: async () => undefined,
	handle: async () => {
		throw new Error("not served yet");
	},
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
	closeSockets();
	hub.close();
	await new Promise<void>((resolve) => server.close(() => resolve()));
	await composition.close();
	process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
