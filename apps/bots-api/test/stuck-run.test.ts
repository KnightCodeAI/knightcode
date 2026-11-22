// The stuck guard on Node (node-runtime.md section 11.17), against a real Postgres (skipped without
// BOTS_TEST_DATABASE_URL) and the fake model server: a run whose model does not answer is reported once at 15 quiet
// minutes and stopped at 45. The bot alarm job's check is called here on a moved clock, from outside the process that
// holds the bot. From the Worker's stuck-run.test.ts.
import { checkStuck, STUCK_REMIND_MS, STUCK_STOP_MS } from "@knightcode/bots-adapters";
import { scopedDatabase } from "@knightcode/bots-db";
import { testServerUrl } from "@knightcode/bots-db/testing";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accountWithBot, type ApiHarness, openApiHarness, socketTicket, uiSocket } from "./support/api-harness.ts";

describe.skipIf(!testServerUrl)("stuck runs", () => {
	let harness: ApiHarness;
	let front = "";
	let pool: pg.Pool;

	beforeAll(async () => {
		harness = await openApiHarness();
		front = (await harness.start({ idleMs: 30_000 })).base;
		pool = new pg.Pool({ connectionString: harness.database.runtimeUrl, max: 2 });
	}, 180_000);

	afterAll(async () => {
		await pool?.end();
		await harness?.close();
	});

	it("tells the owner about a run with no progress, then stops it", async () => {
		const { client, accountId, bot } = await accountWithBot(front, "Scout");
		// A model that takes far longer to answer than the test.
		await fetch(`${harness.models.url.replace(/\/v1$/, "")}/__script`, {
			method: "POST",
			body: JSON.stringify({ forBot: { Scout: [{ text: "finally", delayMs: 60_000 }] } }),
		});
		const config = { pool, database: scopedDatabase(pool), jobs: { add: async () => {}, remove: async () => {} } };
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId: bot.id, text: "do the thing", requestId: "r-stuck" });
		await expect.poll(() => socket.view(bot.id)?.running, { timeout: 30_000 }).toBe(true);
		const events = () => (socket.view(bot.id)?.entries ?? []).flatMap((entry) => (entry.kind === "event" ? [entry.text] : []));

		// The first look starts the count; nothing is said yet.
		const start = Date.now();
		await checkStuck(config, accountId, bot.id, start);
		await new Promise((resolve) => setTimeout(resolve, 500));
		expect(events()).toEqual([]);
		await checkStuck(config, accountId, bot.id, start + STUCK_REMIND_MS);
		await expect.poll(events).toEqual(["Scout has made no progress for 15 minutes. It is stopped at 45 minutes; you can stop it now."]);
		// The reminder is said once.
		await checkStuck(config, accountId, bot.id, start + STUCK_REMIND_MS + 60_000);
		await new Promise((resolve) => setTimeout(resolve, 500));
		expect(events()).toHaveLength(1);
		await checkStuck(config, accountId, bot.id, start + STUCK_STOP_MS);
		await expect.poll(() => events()[1]).toBe("Stopped: Scout made no progress for 45 minutes. Send a message to carry on.");
		await expect.poll(() => socket.view(bot.id)?.running, { timeout: 15_000 }).toBe(false);
		socket.ws.close();
	}, 90_000);
});
