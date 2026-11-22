// The worker end to end against a real Postgres (skipped without BOTS_TEST_DATABASE_URL): a job added through the
// adder, as bots-api adds it, runs in a started worker, and a job key keeps one pending job per key; the backup
// delivery, the plugin index and the bank links' renewal run as their jobs.
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrateJobQueue, openJobAdder, startWorker } from "@knightcode/bots-adapters/providers/jobs/graphile";
import { RUNTIME_ROLE, scopedDatabase } from "@knightcode/bots-db";
import type { WriteAdapter } from "@knightcode/bots-core/actions";
import { gate } from "@knightcode/bots-core/approvals";
import { gateContext } from "@knightcode/bots-adapters";
import { createTestDatabase, type TestDatabase, testServerUrl } from "@knightcode/bots-db/testing";
import { createHealthApp } from "../src/health.ts";
import { CRONTAB, jobHandlers } from "../src/jobs.ts";
import { pluginParts } from "@knightcode/bots-core/connectors";
import { parseCrontab } from "graphile-worker";
import { grantCredits, unitCost } from "@knightcode/bots-core/billing";
import { type BankData, linkBank } from "@knightcode/bots-core/payments";
import { importKek } from "@knightcode/bots-core/vault";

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

	// The backup delivery (runtime rule 2): an action approved in a process that then lost its direct delivery is sent by
	// the worker's job, once; a `neither` action whose outcome is unknown is never sent again.
	it("delivers an approved action whose direct send failed, through the backup delivery job", async () => {
		const owner = new pg.Client({ connectionString: database.ownerUrl });
		await owner.connect();
		await owner.query("INSERT INTO accounts (id, workspace_id, created_at) VALUES ('acct-jobs', 'acct-jobs', 0)");
		await owner.query("INSERT INTO bots (id, account_id, name, purpose, created_at) VALUES ('bot-jobs', 'acct-jobs', 'Bot', '', 0)");
		await owner.end();
		const pool = new pg.Pool({ connectionString: database.runtimeUrl, max: 4 });
		const adder = await openJobAdder(database.runtimeUrl);
		let attempts = 0;
		const flaky: WriteAdapter = { id: "test.flaky", kind: "idempotent", send: async () => (++attempts === 1 ? { ok: false, error: "503" } : { ok: true, confirmed: true }) };
		const actions = { pool, database: scopedDatabase(pool), models: {}, kek: undefined as never, jobs: adder, adapters: new Map([["test.flaky", flaky]]) };
		const seen: string[] = [];
		const runner = await startWorker({ connectionString: database.runtimeUrl, handlers: jobHandlers({ ran: (name) => seen.push(name) }, { wake: async () => ({ where: "elsewhere" }) }, actions) });
		try {
			// Allowed by an Allow rule: it runs at once, its first send fails, and the backup job is queued.
			await actions.database.account("acct-jobs", (sql) =>
				sql.query("INSERT INTO account_docs (account_id, key, value) VALUES ('acct-jobs', 'approvals', $1::jsonb)", [
					JSON.stringify({ mode: "ask", allow: [{ id: "r", kind: "tool", value: "test.flaky" }], block: [] }),
				]),
			);
			const context = { ...gateContext(actions, "acct-jobs", "bot-jobs"), outside: async () => false };
			const result = await gate(context, { tool: "test.flaky", title: "post", target: "x", args: {} });
			expect(result).toMatchObject({ decision: "run", state: "pending" });
			expect(attempts).toBe(1);
			// Due at once for the test, as if the direct delivery's time ran out.
			await adder.add("action-delivery", { botId: "bot-jobs", accountId: "acct-jobs", actionId: (result as { actionId: string }).actionId }, { jobKey: `action-delivery:bot-jobs:${(result as { actionId: string }).actionId}` });
			await expect.poll(() => attempts, { timeout: 15_000 }).toBe(2);
			// Settled: its own backup job is gone, and nothing sends it again.
			const jobs = new pg.Client({ connectionString: database.ownerUrl });
			await jobs.connect();
			try {
				await expect
					.poll(async () => (await jobs.query("SELECT count(*)::int AS n FROM graphile_worker._private_jobs WHERE key LIKE 'action-delivery:%'")).rows[0].n, { timeout: 15_000 })
					.toBe(0);
			} finally {
				await jobs.end();
			}
			expect(attempts).toBe(2);
			const state = await actions.database.account("acct-jobs", (sql) => sql.query<{ state: string }>("SELECT state FROM actions"));
			expect(state.rows.map((row) => row.state)).toEqual(["confirmed"]);
			expect(seen).toContain("action-delivery");
		} finally {
			await runner.stop();
			await adder.close();
			await pool.end();
		}
	}, 60_000);

	// The Worker's user object renewed bank links from its alarm; here the bank-renewal job does, and arms itself again.
	it("renews a due bank link through the bank-renewal job: an unpaid month is marked, the owner told, and the job armed again", async () => {
		const owner = new pg.Client({ connectionString: database.ownerUrl });
		await owner.connect();
		await owner.query("INSERT INTO accounts (id, workspace_id, created_at) VALUES ('acct-bank', 'acct-bank', 0)");
		const pool = new pg.Pool({ connectionString: database.runtimeUrl, max: 4 });
		const adder = await openJobAdder(database.runtimeUrl);
		const removed: string[] = [];
		const bank: BankData = {
			linkToken: async () => "link-token",
			exchange: async () => ({ accessToken: "access-1", itemId: "item-1" }),
			removeItem: async (token) => void removed.push(token),
			accounts: async () => [{ id: "acc-1", name: "Checking", mask: "0042", type: "depository", balance: 10, currency: "USD" }],
		};
		const finance = { database: scopedDatabase(pool), kek: await importKek(btoa(String.fromCharCode(...new Uint8Array(32).fill(7)))), bank };
		const actions = { pool, database: scopedDatabase(pool), models: {}, kek: finance.kek, jobs: adder };
		const seen: string[] = [];
		const runner = await startWorker({ connectionString: database.runtimeUrl, handlers: jobHandlers({ ran: (name) => seen.push(name) }, { wake: async () => ({ where: "elsewhere" }) }, actions, undefined, undefined, finance) });
		try {
			// One month paid on linking; the next is due now and there is no credit left for it.
			await finance.database.account("acct-bank", (sql) => grantCredits(sql, "acct-bank", unitCost("bank"), "seed-bank"));
			expect(await linkBank(finance, "acct-bank", "public-1")).not.toBe("insufficient");
			await owner.query("UPDATE bank_links SET renews_at = $1", [Date.now() - 1]);
			await adder.add("bank-renewal", { accountId: "acct-bank" }, { jobKey: "bank-renewal:acct-bank" });
			await expect.poll(() => seen.includes("bank-renewal"), { timeout: 15_000 }).toBe(true);
			const link = (await owner.query<{ unpaid_since: string | null }>("SELECT unpaid_since FROM bank_links WHERE item_id = 'item-1'")).rows[0];
			expect(link?.unpaid_since).not.toBeNull();
			expect((await owner.query("SELECT title FROM inbox_items WHERE account_id = 'acct-bank'")).rows).toEqual([{ title: "A bank link's monthly fee could not be paid" }]);
			expect(removed).toEqual([]);
			// Armed again for the grace's end.
			expect((await owner.query("SELECT 1 FROM graphile_worker._private_jobs WHERE key = 'bank-renewal:acct-bank'")).rowCount).toBe(1);
		} finally {
			await runner.stop();
			await adder.close();
			await pool.end();
			await owner.end();
		}
	}, 60_000);

	// The Worker's daily cron (17 4 * * *) is graphile's crontab here; the job indexes the marketplaces into the global
	// plugin_catalog, which every account reads. From the Worker's plugin-parts.test.ts "the scheduled index asks GitHub
	// for the listing with a User-Agent (it refuses requests without one) and stores the parts".
	it("indexes the plugin marketplaces on the daily crontab, asking GitHub with a User-Agent", async () => {
		expect(parseCrontab(CRONTAB).map((item) => item.task)).toEqual(["plugin-index"]);
		const pool = new pg.Pool({ connectionString: database.runtimeUrl, max: 2 });
		const PATHS = ["plugins/pr-tools/commands/review.md", "plugins/pr-tools/agents/test-writer.md", "plugins/pr-tools/skills/changelog/SKILL.md"];
		const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input instanceof Request ? input.url : input);
			if (url === "https://api.github.com/repos/anthropics/claude-plugins-official/git/trees/HEAD?recursive=1")
				return new Headers(init?.headers).get("user-agent") ? Response.json({ tree: PATHS.map((path) => ({ path, type: "blob" })) }) : new Response("forbidden", { status: 403 });
			if (url === "https://raw.githubusercontent.com/anthropics/claude-plugins-official/HEAD/.claude-plugin/marketplace.json")
				return Response.json({ plugins: [{ name: "pr-tools", source: "./plugins/pr-tools" }] });
			return new Response("not found", { status: 404 });
		}) as typeof fetch;
		const seen: string[] = [];
		const actions = { pool, database: scopedDatabase(pool), models: {}, kek: undefined as never, jobs: { add: async () => {}, remove: async () => {} } };
		const handlers = jobHandlers({ ran: (name) => seen.push(name) }, { wake: async () => ({ where: "elsewhere" }) }, actions, { connectors: () => undefined as never, fetch: fetcher });
		try {
			await handlers["plugin-index"]({});
			expect(seen).toEqual(["plugin-index"]);
			const parts = await actions.database.system("test", (sql) => pluginParts(sql, "pr-tools"));
			expect(parts!.parts.map((part) => `${part.kind}:${part.name}`)).toEqual(["command:review", "agent:test-writer", "skill:changelog"]);
			// Read by any account; written only by the system scope.
			const owner = new pg.Client({ connectionString: database.ownerUrl });
			await owner.connect();
			try {
				await owner.query("INSERT INTO accounts (id, workspace_id, created_at) VALUES ('acct-plugins', 'acct-plugins', 0)");
			} finally {
				await owner.end();
			}
			const read = await actions.database.account("acct-plugins", (sql) => sql.query("SELECT id FROM plugin_catalog"));
			expect(read.rows).toEqual([{ id: "pr-tools" }]);
			await expect(actions.database.account("acct-plugins", (sql) => sql.query("DELETE FROM plugin_catalog"))).resolves.toMatchObject({ rowCount: 0 });
		} finally {
			await pool.end();
		}
	});
});
