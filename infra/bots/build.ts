// Builds the four Node entry points of the Bots image with esbuild: apps/bots-api/dist/main.js,
// apps/bots-worker/dist/main.js, infra/bots/dist/migrate.js and infra/bots/dist/supervisor.js. Run `prisma generate`
// (bots-db) first; the generated client is bundled like any other source. Run from the repo root:
// `node infra/bots/build.ts`.
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));

const entries = [
	{ entry: "apps/bots-api/src/main.ts", out: "apps/bots-api/dist/main.js" },
	{ entry: "apps/bots-worker/src/main.ts", out: "apps/bots-worker/dist/main.js" },
	{ entry: "infra/bots/src/migrate.ts", out: "infra/bots/dist/migrate.js" },
	{ entry: "infra/bots/src/supervisor/main.ts", out: "infra/bots/dist/supervisor.js" },
];

// Bundling these breaks them: pg's optional native binding, ws's optional speedups, the S3 client's optional
// credential providers. The image installs them as dependencies.
const EXTERNAL = ["pg-native", "bufferutil", "utf-8-validate", "@aws-sdk/*", "@smithy/*"];

for (const { entry, out } of entries) {
	await build({
		absWorkingDir: root,
		entryPoints: [entry],
		outfile: out,
		bundle: true,
		platform: "node",
		target: "node24",
		format: "esm",
		sourcemap: true,
		external: EXTERNAL,
		// CommonJS dependencies (pg, graphile-worker) call require(); an ESM bundle gets one.
		banner: {
			js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
		},
		logLevel: "warning",
	});
	console.info(`built ${out}`);
}
