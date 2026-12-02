// The KnightCode Bots web app. It builds to web/dist, which the Worker serves as static assets.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const here = fileURLToPath(new URL(".", import.meta.url));

/** Local captures used to compare screens; outside the repository and optional. */
export const REFERENCE_DIR = process.env.BOTS_REFERENCE_DIR ?? resolve(here, "../../../../kc-bots-reference");

/** Serves seeds from the reference folder to the fake backend at /__seed/<name>.json, in development only. */
function referenceSeed(): Plugin {
	return {
		name: "knightcode-bots-reference-seed",
		apply: "serve",
		configureServer(server) {
			server.middlewares.use("/__seed/", (request, response) => {
				// `reference` is seed.json; other names are variants, such as one with a group for the group screen.
				const name = /^\/([a-z][a-z-]*)\.json$/.exec(request.url ?? "")?.[1];
				const file = name && resolve(REFERENCE_DIR, name === "reference" ? "seed.json" : `seed.${name}.json`);
				if (!file || !existsSync(file)) {
					response.statusCode = 404;
					response.end();
					return;
				}
				response.setHeader("content-type", "application/json");
				response.end(readFileSync(file));
			});
		},
	};
}

/** The fake backend's screen page at /__fake/screen, a stand-in for noVNC, in development only. */
function fakeScreen(): Plugin {
	return {
		name: "knightcode-bots-fake-screen",
		apply: "serve",
		configureServer(server) {
			server.middlewares.use("/__fake/screen", (_request, response) => {
				response.setHeader("content-type", "text/html; charset=utf-8");
				response.end(readFileSync(resolve(here, "fake-screen.html")));
			});
		},
	};
}

/** The service worker at /sw.js: compiled from src/sw.ts on request in development, built beside the app. */
function serviceWorker(): Plugin {
	return {
		name: "knightcode-bots-service-worker",
		configureServer(server) {
			server.middlewares.use("/sw.js", async (_request, response) => {
				const result = await server.transformRequest("/src/sw.ts");
				response.setHeader("content-type", "text/javascript");
				// A classic worker script: drop the empty export that keeps the source a module (the build drops it too).
				response.end((result?.code ?? "").replace(/^export \{\};?$/m, ""));
			});
		},
	};
}

/**
 * Dev responses say `no-store`. Vite's own `no-cache` loses to the dev tunnel's 4-hour browser TTL, which kept
 * unversioned modules such as styles.css stale after edits.
 */
function noStore(): Plugin {
	return {
		name: "knightcode-bots-no-store",
		apply: "serve",
		configureServer(server) {
			server.middlewares.use((_request, response, next) => {
				const setHeader = response.setHeader.bind(response);
				response.setHeader = (name, value) =>
					setHeader(name, name.toLowerCase() === "cache-control" ? "no-store" : value);
				response.setHeader("cache-control", "no-store");
				next();
			});
		},
	};
}

export default defineConfig({
	root: here,
	plugins: [noStore(), react(), referenceSeed(), fakeScreen(), serviceWorker()],
	build: {
		outDir: "dist",
		emptyOutDir: true,
		rollupOptions: {
			input: { main: resolve(here, "index.html"), sw: resolve(here, "src/sw.ts") },
			// The worker keeps a fixed name at the root, so its scope is the whole app.
			output: { entryFileNames: (chunk) => (chunk.name === "sw" ? "sw.js" : "assets/[name]-[hash].js") },
		},
	},
	server: {
		port: 5190,
		strictPort: true,
		// Against the real Worker (BOTS_API_URL, the browser tests' wrangler dev): its paths go to it, sockets included.
		// Shared pages are "^/p/" (a pattern), so the app's own /pages stays here.
		...(process.env.BOTS_API_URL
			? { proxy: Object.fromEntries(["/api", "/auth", "/hooks", "/feeds", "/__dev", "/v1", "^/p/", "^/t/"].map((path) => [path, { target: process.env.BOTS_API_URL, ws: true }])) }
			: {}),
	},
});
