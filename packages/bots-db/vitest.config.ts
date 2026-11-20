import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		environment: "node",
		include: ["test/**/*.test.ts"],
		// Each file creates and migrates a database of its own, which takes a few seconds.
		hookTimeout: 60_000,
		reporters: process.env.GITHUB_ACTIONS ? ["dot", "github-actions"] : ["default"],
	},
});
