// Builds the four Node entry points of the Bots image with esbuild: apps/bots-api/dist/main.js,
// apps/bots-worker/dist/main.js, infra/bots/dist/migrate.js and infra/bots/dist/supervisor.js. Run `prisma generate`
// (bots-db) first; the generated client is bundled like any other source. Run from the repo root:
// `node infra/bots/build.ts`.
import { build } from "esbuild";
import { bundleOptions } from "./bundle.ts";

const entries = [
	{ entry: "apps/bots-api/src/main.ts", out: "apps/bots-api/dist/main.js" },
	{ entry: "apps/bots-worker/src/main.ts", out: "apps/bots-worker/dist/main.js" },
	{ entry: "infra/bots/src/migrate.ts", out: "infra/bots/dist/migrate.js" },
	{ entry: "infra/bots/src/supervisor/main.ts", out: "infra/bots/dist/supervisor.js" },
];

for (const { entry, out } of entries) {
	await build({ ...bundleOptions, entryPoints: [entry], outfile: out });
	console.info(`built ${out}`);
}
