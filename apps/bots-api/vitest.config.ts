import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		environment: "node",
		include: ["test/**/*.test.ts"],
		// Each file that needs Postgres creates and migrates a database of its own.
		hookTimeout: 120_000,
	},
});
