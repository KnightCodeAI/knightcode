// What only a bundle can break: code that loads a file next to itself at run time finds none in a single-file bundle.
// A small entry is bundled with the image's own options and run with Node, as the image runs bots-api and bots-worker.
import { build } from "esbuild";
import { execFile } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, expect, it } from "vitest";
import { bundleOptions, root } from "../bundle.ts";

// Inside the repository, as the image's bundles are: their external packages resolve from its node_modules.
const dir = join(root, "infra/bots/dist/bundle-test");
await mkdir(dir, { recursive: true });
afterAll(() => rm(dir, { recursive: true, force: true }));

/** Bundles `contents` as an entry point at the repository root, runs it with Node and returns what it printed. */
async function run(contents: string): Promise<string> {
	const outfile = join(dir, `entry-${crypto.randomUUID()}.mjs`);
	await build({ ...bundleOptions, sourcemap: false, stdin: { contents, resolveDir: root, loader: "ts" }, outfile });
	const { stdout } = await promisify(execFile)(process.execPath, [outfile]);
	return stdout.trim();
}

// Every sign-in flow a bot can use, loaded as a bot run loads it.
const LOAD_ALL = `
import * as load from "@knightcode/ai/auth/oauth/load";
const flows = await Promise.all([
	load.loadAnthropicOAuth(), load.loadOpenAICodexOAuth(), load.loadOpenAIChatGPTOAuth(), load.loadGitHubCopilotOAuth(),
	load.loadOpenRouterOAuth(), load.loadKimiCodingOAuth(), load.loadMetaOAuth(), load.loadXaiOAuth(),
]);
console.log(flows.every((flow) => typeof flow?.login === "function"));
`;

it("the bundled entry points load every model provider's sign-in flow", async () => {
	const registered = `import { registerSignInFlows } from "@knightcode/bots-adapters";\nregisterSignInFlows();\n${LOAD_ALL}`;
	expect(await run(registered)).toBe("true");
}, 120_000);

it("without the registration a bundle cannot find the flows, which is why the entry points register them", async () => {
	await expect(run(LOAD_ALL)).rejects.toThrow(/Cannot find module/);
}, 120_000);
