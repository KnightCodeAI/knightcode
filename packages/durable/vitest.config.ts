import { defineConfig, mergeConfig } from "vitest/config";
import baseConfig from "../../vitest.base.ts";

export default mergeConfig(
	baseConfig,
	defineConfig({
		test: {
			globals: true,
			environment: "node",
			// The hang guard of a case and of a hook: no case races the machine's speed with a deadline of its own
			// (vitest's 5 s default failed code-mode restart cases on a loaded machine with nothing wrong).
			testTimeout: 120_000,
			hookTimeout: 120_000,
			// The second prints the waits a failed case was stuck in.
			setupFiles: ["./test/setup-document-retention.ts", "./test/pending-setup.ts"],
			reporters: process.env.GITHUB_ACTIONS ? ["dot", "github-actions"] : ["dot"],
		},
	}),
);
