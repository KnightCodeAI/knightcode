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
import type { OAuthConfig } from "@knightcode/bots-core/auth";
import { type ModelsConfig, modelsConfigFrom } from "@knightcode/bots-core/bots";

/** What the API server runs on. */
export interface ApiComposition {
	port: number;
	database: Database;
	fanout: Fanout;
	jobs: JobAdder;
	/** The migration folders the database must have applied before `/readyz` passes. */
	expectedMigrations: string[];
	/** Signs sessions, tickets and email codes. */
	sessionSecret: string;
	appOrigin: string;
	oauth: OAuthConfig;
	models: ModelsConfig;
	/** `/__dev/*`: BOTS_DEV_SEED=1, development and browser tests only. */
	devRoutes: boolean;
	/** The built web app, when this process serves it (BOTS_WEB_ROOT). */
	webRoot?: string;
	close(): Promise<void>;
}

/** Builds the API's dependencies from `env` (`process.env` in main). */
export async function composeApi(env: Readonly<Record<string, string | undefined>>): Promise<ApiComposition> {
	const urls = databaseUrls(env);
	const sessionSecret = env.SESSION_SECRET?.trim();
	if (!sessionSecret) throw new Error("SESSION_SECRET is not set");
	const database = openDatabase(urls.url, { applicationName: "bots-api", poolMax: positive(env.DB_POOL_MAX) ?? 8 });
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
		sessionSecret,
		appOrigin: env.APP_ORIGIN?.trim() || "https://bots.knightcode.dev",
		oauth: oauthConfig(env),
		models: modelsConfigFrom(env),
		devRoutes: env.BOTS_DEV_SEED === "1",
		...(env.BOTS_WEB_ROOT?.trim() ? { webRoot: env.BOTS_WEB_ROOT.trim() } : {}),
		async close() {
			await jobs.close();
			await fanout.close();
			await database.close();
		},
	};
}

/** The OAuth apps, and in tests the emulators. */
function oauthConfig(env: Readonly<Record<string, string | undefined>>): OAuthConfig {
	return {
		appOrigin: env.APP_ORIGIN?.trim() || "https://bots.knightcode.dev",
		github: { clientId: env.GITHUB_CLIENT_ID ?? "", clientSecret: env.GITHUB_CLIENT_SECRET ?? "" },
		google: { clientId: env.GOOGLE_CLIENT_ID ?? "", clientSecret: env.GOOGLE_CLIENT_SECRET ?? "" },
		...(env.EMULATE_GITHUB_URL ? { emulateGithubUrl: env.EMULATE_GITHUB_URL } : {}),
		...(env.EMULATE_GOOGLE_URL ? { emulateGoogleUrl: env.EMULATE_GOOGLE_URL } : {}),
	};
}


function positive(value: string | undefined): number | undefined {
	if (value === undefined || value.trim() === "") return undefined;
	const number = Number(value);
	if (!Number.isInteger(number) || number <= 0) throw new Error(`expected a positive whole number, got "${value}"`);
	return number;
}
