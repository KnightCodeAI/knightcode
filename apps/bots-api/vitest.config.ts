import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		environment: "node",
		include: ["test/**/*.test.ts"],
		// Each file that needs Postgres creates and migrates a database of its own.
		hookTimeout: 120_000,
		// Each file starts two or three API processes, each with its own pools: more files at once than this ran the test
		// Postgres out of connections (its default 100 was reached on a 16-core machine).
		maxWorkers: 4,
	},
});
