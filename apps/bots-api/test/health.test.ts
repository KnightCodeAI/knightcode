// The API's health endpoints, against a real Postgres (the readiness cases skip without BOTS_TEST_DATABASE_URL).
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { databasePackageDir, migrationFolders } from "@knightcode/bots-db";
import { createTestDatabase, testServerUrl } from "@knightcode/bots-db/testing";
import { createApp } from "../src/app.ts";

describe("healthz", () => {
	it("answers without touching the database", async () => {
		const pool = { query: () => Promise.reject(new Error("must not be called")) };
		const app = createApp({ pool, expectedMigrations: [] });
		const response = await app.request("/healthz");
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ ok: true });
		expect((await app.request("/health")).status).toBe(200);
	});

	it("answers 404 with the API's error shape for anything else", async () => {
		const app = createApp({ pool: { query: () => Promise.reject(new Error("unused")) }, expectedMigrations: [] });
		const response = await app.request("/nowhere");
		expect(response.status).toBe(404);
		expect(await response.json()).toEqual({ error: "not_found" });
	});
});

describe.skipIf(!testServerUrl)("readyz", () => {
	let pool: pg.Pool;
	let empty: pg.Pool;
	let drop: () => Promise<void>;

	beforeAll(async () => {
		const migrated = await createTestDatabase();
		const bare = await createTestDatabase();
		// An unmigrated database: the migration history table dropped.
		const owner = new pg.Client({ connectionString: bare.ownerUrl });
		await owner.connect();
		await owner.query("DROP TABLE _prisma_migrations");
		await owner.end();
		pool = new pg.Pool({ connectionString: migrated.runtimeUrl, max: 1 });
		empty = new pg.Pool({ connectionString: bare.runtimeUrl, max: 1 });
		drop = async () => {
			await migrated.drop();
			await bare.drop();
		};
	}, 120_000);

	afterAll(async () => {
		await pool?.end();
		await empty?.end();
		await drop?.();
	});

	it("is ready once the database answers and its migrations are at head", async () => {
		const app = createApp({ pool, expectedMigrations: migrationFolders(databasePackageDir({})) });
		const response = await app.request("/readyz");
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ ok: true });
	});

	it("is not ready while a migration is pending", async () => {
		const app = createApp({ pool, expectedMigrations: [...migrationFolders(databasePackageDir({})), "9999_next"] });
		const response = await app.request("/readyz");
		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({ ok: false, reason: "migrations_pending" });
		const bare = await createApp({ pool: empty, expectedMigrations: migrationFolders(databasePackageDir({})) }).request("/readyz");
		expect(await bare.json()).toEqual({ ok: false, reason: "migrations_pending" });
	});

	it("is not ready when the database does not answer", async () => {
		const unreachable = new pg.Pool({ connectionString: "postgres://nobody:nothing@127.0.0.1:1/none", connectionTimeoutMillis: 2_000 });
		try {
			const response = await createApp({ pool: unreachable, expectedMigrations: [] }).request("/readyz");
			expect(response.status).toBe(503);
			expect(await response.json()).toEqual({ ok: false, reason: "database_unreachable" });
		} finally {
			await unreachable.end();
		}
	});
});
