// The database package: the Postgres client, row-level security scopes, migrations and the readiness check.
export {
	type Database,
	type DatabaseOptions,
	type DatabaseUrls,
	databaseUrls,
	loginIsBound,
	openDatabase,
	type PrismaClient,
	SINGLE_LOGIN_WARNING,
	UNBOUND_LOGIN_WARNING,
} from "./client.ts";
export {
	databasePackageDir,
	deployMigrations,
	migrationFolders,
	migrationsAtHead,
	provisionRuntimeLogin,
} from "./migrate.ts";
export { RUNTIME_ROLE } from "./roles.ts";
export { asSystem, inAccount, type ScopedClient } from "./scope.ts";
