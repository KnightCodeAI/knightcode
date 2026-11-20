// The worker end to end against a real Postgres (skipped without BOTS_TEST_DATABASE_URL): a job added through the
// adder, as bots-api adds it, runs in a started worker, and a job key keeps one pending job per key.
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrateJobQueue, openJobAdder, startWorker } from "@knightcode/bots-adapters/providers/jobs/graphile";
import { RUNTIME_ROLE } from "@knightcode/bots-db";
import { createTestDatabase, type TestDatabase, testServerUrl } from "@knightcode/bots-db/testing";
import { createHealthApp } from "../src/health.ts";
import { jobHandlers } from "../src/jobs.ts";

describe.skipIf(!testServerUrl)("jobs", () => {
	let database: TestDatabase;

	beforeAll(async () => {
		database = await createTestDatabase();
		await migrateJobQueue(database.ownerUrl, RUNTIME_ROLE);
	}, 120_000);

	afterAll(async () => {
		await database?.drop();
	});

	it("runs a job another process added, as the runtime login", async () => {
		const seen: string[] = [];
		const runner = await startWorker({ connectionString: database.runtimeUrl, handlers: jobHandlers({ ran: (name) => seen.push(name) }, { wake: async () => ({ where: "elsewhere" }) }) });
		const adder = await openJobAdder(database.runtimeUrl);
		try {
			await adder.add("no-op", { note: "from the test" });
			await expect.poll(() => seen, { timeout: 15_000 }).toEqual(["no-op"]);
		} finally {
			await adder.close();
			await runner.stop();
		}
	});

	it("keeps one pending job per job key", async () => {
		const adder = await openJobAdder(database.runtimeUrl);
		const later = new Date(Date.now() + 60 * 60_000);
		try {
			await adder.add("no-op", { note: "first" }, { jobKey: "no-op:once", runAt: later });
			await adder.add("no-op", { note: "second" }, { jobKey: "no-op:once", runAt: later });
		} finally {
			await adder.close();
		}
		const owner = new pg.Client({ connectionString: database.ownerUrl });
		await owner.connect();
		try {
			const { rows } = await owner.query<{ payload: { note: string } }>(
				"SELECT payload FROM graphile_worker._private_jobs WHERE key = 'no-op:once'",
			);
			expect(rows.map((row) => row.payload.note)).toEqual(["second"]);
		} finally {
			await owner.end();
		}
	});

	it("reports the runner and the jobs it ran on /healthz", async () => {
		const up = createHealthApp({ running: () => true, jobsRun: () => ({ "no-op": 2 }) });
		const response = await up.request("/healthz");
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ ok: true, jobsRun: { "no-op": 2 } });
		const down = await createHealthApp({ running: () => false, jobsRun: () => ({}) }).request("/healthz");
		expect(down.status).toBe(503);
	});
});
