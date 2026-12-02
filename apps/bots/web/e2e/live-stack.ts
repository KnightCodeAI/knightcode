// The browser suite's real backend, kept running for checking a change by hand: bots-api and bots-worker on a fresh
// test database with the emulated services, the fake computer and the scripted fake model. Start Vite beside it with
// BOTS_API_URL=http://127.0.0.1:8799 and open http://localhost:5190. Stops on Ctrl+C (the database is dropped).
import globalSetup from "./global-setup.ts";

// The fake models read images here, so picture handling can be checked by hand.
process.env.BOTS_DEV_MODEL_VISION = "1";

const stop = await globalSetup();
console.log(
	JSON.stringify(
		{
			api: process.env.E2E_WORKER_URL,
			models: process.env.BOTS_FAKE_MODEL_URL,
			composio: process.env.E2E_COMPOSIO_URL,
			mcp: process.env.E2E_MCP_URL,
			log: process.env.E2E_DEV_LOG,
			mail: process.env.E2E_MAIL_LOG,
		},
		null,
		1,
	),
);
console.log("[live] ready");
const quit = async () => {
	await stop();
	process.exit(0);
};
process.on("SIGINT", quit);
process.on("SIGTERM", quit);
await new Promise(() => undefined);
