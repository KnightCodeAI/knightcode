// The desktop relay across processes, against a real Postgres (skipped without BOTS_TEST_DATABASE_URL). The
// "holder" process holds the desktop link (its lease and the socket); the "runner" process, which never sees the
// socket, asks through Postgres. Required by node-runtime.md section 7.3.
import { openFanout, type Fanout, withLease } from "@knightcode/bots-db";
import { createTestDatabase, type TestDatabase, testServerUrl } from "@knightcode/bots-db/testing";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	createDesktopRelay,
	DesktopGone,
	type DesktopRequest,
	desktopLink,
	desktopOnline,
} from "../src/desktop/index.ts";

const ACCOUNT = "acct-desktop";

describe.skipIf(!testServerUrl)("desktop relay", () => {
	let database: TestDatabase;
	const open: { pool: pg.Pool; fanout: Fanout }[] = [];

	beforeAll(async () => {
		database = await createTestDatabase();
	}, 120_000);

	afterAll(async () => {
		for (const { pool, fanout } of open) {
			await fanout.close().catch(() => undefined);
			await pool.end().catch(() => undefined);
		}
		await database?.drop();
	});

	async function process() {
		const pool = new pg.Pool({ connectionString: database.runtimeUrl, max: 4 });
		const fanout = await openFanout({ connectionString: database.runtimeUrl });
		open.push({ pool, fanout });
		return { pool, fanout, relay: createDesktopRelay(pool, fanout) };
	}

	const collect = async (stream: AsyncIterable<string>) => {
		let text = "";
		for await (const piece of stream) text += piece;
		return text;
	};

	it("gives a run in another process a streamed local-model reply and a desktopExec result", async () => {
		const holder = await process();
		const runner = await process();
		const asked: DesktopRequest[] = [];
		// A model answer long enough to need many chunks, delivered in uneven pieces as a network does.
		const longAnswer = Array.from({ length: 4_000 }, (_, i) => `token${i} `).join("");
		let release!: () => void;
		const holding = withLease(holder.pool, `desktop:${ACCOUNT}`, { ttlMs: 5_000 }, async (lease) => {
			const stop = holder.relay.hold(ACCOUNT, lease, async function* (request) {
				asked.push(request);
				if (request.kind === "exec") {
					yield JSON.stringify({ ok: true, output: `ran: ${request.command}`, exitCode: 0 });
					return;
				}
				for (let at = 0; at < longAnswer.length; at += 37) yield longAnswer.slice(at, at + 37);
			});
			await new Promise<void>((resolve) => (release = resolve));
			stop();
		});
		await expect
			.poll(
				async () => (await runner.pool.query("SELECT 1 FROM leases WHERE key = $1", [`desktop:${ACCOUNT}`])).rowCount,
			)
			.toBe(1);

		const reply = await collect(
			runner.relay.ask(ACCOUNT, { kind: "tunnel", target: "localhost:11434", request: "POST /v1/chat/completions" }),
		);
		expect(reply).toBe(longAnswer);
		const exec = await collect(
			runner.relay.ask(ACCOUNT, { kind: "exec", botId: "b1", session: "s1", command: "uname -a" }),
		);
		expect(JSON.parse(exec)).toEqual({ ok: true, output: "ran: uname -a", exitCode: 0 });
		expect(asked.map((request) => request.kind)).toEqual(["tunnel", "exec"]);
		release();
		await holding;
	}, 60_000);

	it("fails a request cleanly when the holder dies mid-request, and never sends it again", async () => {
		const holder = await process();
		const runner = await process();
		let runs = 0;
		let started!: () => void;
		const midRequest = new Promise<void>((resolve) => (started = resolve));
		// The holder takes the command, starts it on the PC, then dies: its lease lapses and nothing more is sent.
		void withLease(holder.pool, `desktop:${ACCOUNT}`, { ttlMs: 1_000 }, async (lease) => {
			holder.relay.hold(ACCOUNT, lease, async function* () {
				runs++;
				started();
				yield "partial ";
				await new Promise(() => undefined);
			});
			await new Promise(() => undefined);
		}).catch(() => undefined);
		await expect
			.poll(
				async () => (await runner.pool.query("SELECT 1 FROM leases WHERE key = $1", [`desktop:${ACCOUNT}`])).rowCount,
			)
			.toBe(1);

		const asking = collect(
			runner.relay.ask(
				ACCOUNT,
				{ kind: "exec", botId: "b1", session: "s1", command: "rm -rf build" },
				{ silenceMs: 500 },
			),
		);
		await midRequest;
		// The holder's process dies: its connections end and its lease stops being renewed.
		await open[open.length - 2]!.fanout.close();
		await holder.pool.end();
		await expect(asking).rejects.toBeInstanceOf(DesktopGone);
		await expect(asking).rejects.toThrow("not sent again");

		// A new desktop link comes up: the old request is not run on it.
		const replacement = await process();
		let replayed = 0;
		let release!: () => void;
		const held = withLease(replacement.pool, `desktop:${ACCOUNT}`, { ttlMs: 5_000 }, async (lease) => {
			const stop = replacement.relay.hold(ACCOUNT, lease, async function* () {
				replayed++;
				yield "x";
			});
			await new Promise<void>((resolve) => (release = resolve));
			stop();
		});
		await new Promise((resolve) => setTimeout(resolve, 500));
		expect(runs).toBe(1);
		expect(replayed).toBe(0);
		release();
		await held;
	}, 60_000);

	it("fails a request at once as offline when it comes just after the desktop's socket closed", async () => {
		const holder = await process();
		const runner = await process();
		const sent: string[] = [];
		const link = desktopLink(
			{
				pool: holder.pool,
				relay: holder.relay,
				verifyTicket: async () => ({ accountId: "acct-closing" }),
				sessionLive: async () => true,
			},
			"acct-closing",
			{ send: (text) => void sent.push(text), close: () => undefined },
		);
		await link.message(JSON.stringify({ kind: "auth", ticket: "t" }));
		await expect.poll(() => desktopOnline(runner.pool, "acct-closing"), { timeout: 10_000 }).toBe(true);
		// The app goes away; a request arrives before its lease is let go.
		link.closed();
		const started = Date.now();
		const request = btoa("GET / HTTP/1.1\r\nHost: nas.local\r\n\r\n");
		await expect(
			collect(runner.relay.ask("acct-closing", { kind: "tunnel", target: "nas.local:80", request })),
		).rejects.toThrow(DesktopGone);
		// Not left waiting for an answer the closed socket will never bring.
		expect(Date.now() - started).toBeLessThan(5_000);
		expect(sent.filter((text) => text.includes("proxy-open"))).toEqual([]);
	}, 30_000);

	it("says the computer is not reachable when no desktop is linked", async () => {
		const runner = await process();
		await expect(
			collect(runner.relay.ask("acct-nobody", { kind: "exec", botId: "b1", session: "s1", command: "ls" })),
		).rejects.toThrow("not reachable");
	});
});
