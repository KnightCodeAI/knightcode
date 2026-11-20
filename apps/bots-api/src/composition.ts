// The one place bots-api reads the environment and picks its providers. Everything else receives what it needs from
// here (the import-boundary check holds every other file to it).
import {
	databasePackageDir,
	databaseUrls,
	type Fanout,
	loginIsBound,
	migrationFolders,
	openDatabase,
	openFanout,
	type Database,
	UNBOUND_LOGIN_WARNING,
} from "@knightcode/bots-db";
import { openJobAdder, type JobAdder } from "@knightcode/bots-adapters/providers/jobs/graphile";

/** What the API server runs on. */
export interface ApiComposition {
	port: number;
	database: Database;
	fanout: Fanout;
	jobs: JobAdder;
	/** The migration folders the database must have applied before `/readyz` passes. */
	expectedMigrations: string[];
	close(): Promise<void>;
}

/** Builds the API's dependencies from `env` (`process.env` in main). */
export async function composeApi(env: Readonly<Record<string, string | undefined>>): Promise<ApiComposition> {
	const urls = databaseUrls(env);
	const database = openDatabase(urls.url, { applicationName: "bots-api", poolMax: positive(env.DB_POOL_MAX) ?? 4 });
	// Checked once at start: a database not migrated yet is reported by /readyz, not here.
	if (!(await loginIsBound(database.pool).catch(() => true))) console.warn(`WARNING: ${UNBOUND_LOGIN_WARNING}`);
	const fanout = await openFanout({ connectionString: urls.url });
	const jobs = await openJobAdder(urls.url);
	return {
		port: positive(env.PORT) ?? 8080,
		database,
		fanout,
		jobs,
		expectedMigrations: migrationFolders(databasePackageDir(env)),
		async close() {
			await jobs.close();
			await fanout.close();
			await database.close();
		},
	};
}

function positive(value: string | undefined): number | undefined {
	if (value === undefined || value.trim() === "") return undefined;
	const number = Number(value);
	if (!Number.isInteger(number) || number <= 0) throw new Error(`expected a positive whole number, got "${value}"`);
	return number;
}
