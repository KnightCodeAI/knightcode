// The API's HTTP app. Phase 1 serves health only: `/healthz` says the process is up, `/readyz` that the database
// answers and its migrations are at head. Routes, sockets and the web app arrive in phase 3a, in today's order.
import { Hono } from "hono";
import { migrationsAtHead } from "@knightcode/bots-db";
import type pg from "pg";

export interface AppDependencies {
	pool: Pick<pg.Pool, "query">;
	expectedMigrations: readonly string[];
}

/** Builds the app; `main` serves it, tests call `app.request`. */
export function createApp(dependencies: AppDependencies): Hono {
	const app = new Hono();
	app.get("/healthz", (c) => c.json({ ok: true }));
	// The Worker answered /health; kept so existing checks keep working.
	app.get("/health", (c) => c.json({ ok: true }));
	app.get("/readyz", async (c) => {
		const ready = await readiness(dependencies);
		return c.json(ready, ready.ok ? 200 : 503);
	});
	app.notFound((c) => c.json({ error: "not_found" }, 404));
	return app;
}

type Readiness = { ok: true } | { ok: false; reason: "database_unreachable" | "migrations_pending" };

async function readiness({ pool, expectedMigrations }: AppDependencies): Promise<Readiness> {
	try {
		await pool.query("SELECT 1");
	} catch (error) {
		console.warn("readyz: database unreachable", error instanceof Error ? error.message : error);
		return { ok: false, reason: "database_unreachable" };
	}
	return (await migrationsAtHead(pool, expectedMigrations)) ? { ok: true } : { ok: false, reason: "migrations_pending" };
}
