// The `migrate` entry point (Railway's pre-deploy command, compose's one-shot service): the schema migrations and the
// job queue's schema as the owner login, then the runtime login. Exits 0 when the database is at head.
import { migrateJobQueue } from "@knightcode/bots-adapters/providers/jobs/graphile";
import {
	databasePackageDir,
	databaseUrls,
	deployMigrations,
	provisionRuntimeLogin,
	RUNTIME_ROLE,
	SINGLE_LOGIN_WARNING,
} from "@knightcode/bots-db";

const urls = databaseUrls(process.env);
console.info(
	await deployMigrations({
		migrationUrl: urls.migrationUrl,
		packageDir: databasePackageDir(process.env),
		env: process.env,
	}),
);
await migrateJobQueue(urls.migrationUrl, RUNTIME_ROLE);
if (!urls.separate) console.warn(`WARNING: ${SINGLE_LOGIN_WARNING}`);
else {
	await provisionRuntimeLogin(urls.migrationUrl, urls.url);
	console.info(`runtime login is ready (member of ${RUNTIME_ROLE})`);
}
