import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		environment: "node",
		include: ["test/**/*.test.ts"],
		// Each attempt creates and migrates a database of its own and boots a bots-api process.
		hookTimeout: 120_000,
		testTimeout: 300_000,
		// Attempts share the test Postgres: one file at a time keeps its connections within bounds.
		maxWorkers: 1,
	},
});
