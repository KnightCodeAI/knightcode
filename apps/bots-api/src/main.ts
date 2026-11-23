// bots-api's entry point: composes from the environment and starts the server on $PORT. On SIGTERM or SIGINT it stops
// taking requests, closes its sockets, hands its bots back, finishes the requests in flight and closes its connections.
import { registerSignInFlows } from "@knightcode/bots-adapters";
import { composeApi } from "./composition.ts";
import { startApi } from "./server.ts";

registerSignInFlows();
const composition = await composeApi(process.env);
const api = await startApi(composition);
console.info(`bots-api listening on :${api.port}`);

// One no-op job per start: a job this process adds runs in bots-worker, through Postgres alone.
await composition.jobs
	.add("no-op", { note: `bots-api started at ${new Date().toISOString()}` }, { jobKey: "no-op:bots-api-start" })
	.catch((error: unknown) => console.error("could not add the start-up job", error));

let stopping = false;
async function shutdown(signal: string): Promise<void> {
	if (stopping) return;
	stopping = true;
	console.info(`bots-api: ${signal}, draining`);
	await api.stop();
	await composition.close();
	process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
