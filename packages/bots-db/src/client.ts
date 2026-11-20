// The services' Postgres client: a pg pool behind Prisma's driver adapter, and the database URLs the environment
// gives. Composition roots create one client per process; tests create one per test database.
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import { PrismaClient } from "./generated/prisma/client.ts";

export type { PrismaClient } from "./generated/prisma/client.ts";

/** The two logins: the services' runtime login, and the owner login migrations run as. */
export interface DatabaseUrls {
	/** `DATABASE_URL`: the runtime login, a member of `bots_app`, bound by row-level security. */
	url: string;
	/** `DATABASE_MIGRATION_URL`: the owner. Equal to `url` when only one is given. */
	migrationUrl: string;
	/** Whether two different logins are configured; with one, row-level security is not enforced. */
	separate: boolean;
}

/** Reads the database URLs from an environment record (composition roots pass `process.env`). */
export function databaseUrls(env: Readonly<Record<string, string | undefined>>): DatabaseUrls {
	const url = env.DATABASE_URL?.trim();
	if (!url) throw new Error("DATABASE_URL is not set");
	const migrationUrl = env.DATABASE_MIGRATION_URL?.trim() || url;
	return { url, migrationUrl, separate: migrationUrl !== url };
}

/** Said by migrate when one login does both jobs. */
export const SINGLE_LOGIN_WARNING =
	"DATABASE_MIGRATION_URL is not set, so migrations and the services share one login and row-level security is not enforced. Set DATABASE_MIGRATION_URL to the owner login and DATABASE_URL to a separate login.";

/**
 * Said by a service whose login is not bound by row-level security: a superuser, a login with BYPASSRLS, or the
 * owner of the tables. The service runs, as it would with one login for everything, but nothing stops a query that
 * forgot its account.
 */
export const UNBOUND_LOGIN_WARNING =
	"DATABASE_URL's login bypasses row-level security (a superuser, BYPASSRLS, or the tables' owner). Give the services a separate login; migrate creates it from DATABASE_URL when DATABASE_MIGRATION_URL names the owner.";

/**
 * Whether the pool's login is bound by row-level security: not a superuser, no BYPASSRLS, and not the owner of the
 * tables (an owner is exempt from its tables' policies). The tables' owner is whoever owns `_prisma_migrations`.
 */
export async function loginIsBound(pool: Pick<pg.Pool, "query">): Promise<boolean> {
	const { rows } = await pool.query<{ bound: boolean }>(
		`SELECT NOT r.rolsuper AND NOT r.rolbypassrls
			AND NOT EXISTS (
				SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
				WHERE n.nspname = 'public' AND c.relname = '_prisma_migrations' AND pg_has_role(current_user, c.relowner, 'usage')
			) AS bound
		 FROM pg_roles r WHERE r.rolname = current_user`,
	);
	return rows[0]?.bound === true;
}

export interface DatabaseOptions {
	/** Connections in the pool; 4 by default. */
	poolMax?: number;
	/** Shown in `pg_stat_activity`, so an operator sees which service holds a connection. */
	applicationName: string;
}

/** A pool and a Prisma client over it. `close` ends both. */
export interface Database {
	readonly prisma: PrismaClient;
	readonly pool: pg.Pool;
	close(): Promise<void>;
}

/** Opens the pool and the client. Nothing connects until the first query. */
export function openDatabase(connectionString: string, options: DatabaseOptions): Database {
	const pool = new pg.Pool({
		connectionString,
		max: options.poolMax ?? 4,
		application_name: options.applicationName,
		// A checkout fails instead of queueing forever when Postgres is at max_connections or the pool is saturated.
		connectionTimeoutMillis: 10_000,
		// A connection a failover cut without closing it is found dead within seconds, not hours.
		keepAlive: true,
		keepAliveInitialDelayMillis: 10_000,
	});
	// An idle connection the server closed reports here; without a listener it would crash the process.
	pool.on("error", (error) => console.error(`database pool (${options.applicationName})`, error.message));
	const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
	return {
		prisma,
		pool,
		async close() {
			await prisma.$disconnect();
			await pool.end();
		},
	};
}
