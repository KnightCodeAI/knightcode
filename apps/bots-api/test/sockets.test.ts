// The socket endpoints on a real node HTTP server and a real WebSocket client: an upgrade to a bot's socket path is
// served, any other upgrade is refused (skipped without BOTS_TEST_DATABASE_URL: the bot socket reads Postgres).
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { appendFrame, type Fanout, openFanout } from "@knightcode/bots-db";
import { createTestDatabase, type TestDatabase, testServerUrl } from "@knightcode/bots-db/testing";
import { encodeFrame } from "@knightcode/bots-protocol";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { SocketHub } from "../src/sockets/hub.ts";
import { serveSockets } from "../src/sockets/serve.ts";

describe.skipIf(!testServerUrl)("socket endpoints", () => {
	let database: TestDatabase;
	let pool: pg.Pool;
	let fanout: Fanout;
	let hub: SocketHub;
	let server: Server;
	let closeSockets: () => void;
	let base: string;

	beforeAll(async () => {
		database = await createTestDatabase();
		pool = new pg.Pool({ connectionString: database.runtimeUrl, max: 3 });
		fanout = await openFanout({ connectionString: database.runtimeUrl });
		hub = new SocketHub(fanout);
		server = createServer((_request, response) => response.end("http"));
		closeSockets = serveSockets(server, {
			pool,
			hub,
			verifyTicket: async (ticket) => (ticket === "good" ? { accountId: "acct-ws" } : undefined),
			handle: async () => undefined,
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		base = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
	}, 120_000);

	afterAll(async () => {
		closeSockets?.();
		hub?.close();
		await new Promise((resolve) => server?.close(resolve));
		await fanout?.close();
		await pool?.end();
		await database?.drop();
	});

	it("serves a bot socket: ticket, subscribe, then the bot's frames", async () => {
		const ws = new WebSocket(`${base}/api/bots/wsbot/socket`);
		const received: { type: string; version?: number }[] = [];
		ws.on("message", (data) => received.push(JSON.parse(data.toString())));
		await new Promise((resolve) => ws.once("open", resolve));
		ws.send(JSON.stringify({ type: "auth", ticket: "good" }));
		await expect.poll(() => received.map((frame) => frame.type)).toEqual(["ready"]);
		ws.send(JSON.stringify({ type: "subscribe", botId: "wsbot" }));
		await expect.poll(() => hub.topics()).toContain("bot:wsbot");
		await appendFrame(pool, "acct-ws", "wsbot", {
			version: 1,
			kind: "view",
			frame: encodeFrame({ type: "view", botId: "wsbot", version: 1, view: { entries: [], running: false, hasEarlier: false } }),
		});
		await expect.poll(() => received.map((frame) => frame.version).filter(Boolean)).toEqual([1]);
		ws.close();
		await expect.poll(() => hub.topics()).not.toContain("bot:wsbot");
	});

	it("refuses an upgrade to any other path", async () => {
		const ws = new WebSocket(`${base}/api/elsewhere`);
		const outcome = await new Promise<string>((resolve) => {
			ws.once("open", () => resolve("open"));
			ws.once("error", () => resolve("refused"));
		});
		expect(outcome).toBe("refused");
	});
});
