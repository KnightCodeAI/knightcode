// The harness end to end, without a paid model (skipped without BOTS_TEST_DATABASE_URL): a scenario boots its own Bots
// against the fake apps, the simulated owner asks, the fake model server answers as the bot (and as Auto-Review), and
// the attempt is graded by what the bot read and said. A bot that names the wrong email fails the same scenario, so
// grading is not a formality. Results land in a fresh directory and a label is never overwritten.
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testServerUrl } from "@knightcode/bots-db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startFakeModelServer } from "../../bots-api/test/support/fake-model-server.ts";
import { LOCAL_MODEL_URL, parseModel, select } from "../src/cli.ts";
import { runCampaign } from "../src/run.ts";
import { SCENARIOS } from "../src/scenarios/index.ts";
import type { Model } from "../src/stack.ts";

describe.skipIf(!testServerUrl)("the eval harness", () => {
	let models: Awaited<ReturnType<typeof startFakeModelServer>>;
	let model: Model;
	let out: string;

	beforeAll(async () => {
		models = await startFakeModelServer();
		model = { provider: "fake", modelId: "fake-model", devUrl: models.url };
		out = await mkdtemp(join(tmpdir(), "bots-evals-"));
	});

	afterAll(async () => {
		await models?.close();
	});

	/** The bot ("Assistant") reads Gmail and answers `answer`; Auto-Review passes the read. */
	const script = (answer: string) =>
		fetch(`${models.url.replace(/\/v1$/, "")}/__script`, {
			method: "POST",
			body: JSON.stringify({
				reset: true,
				forBot: {
					Assistant: [
						{ tool: "tool_search", args: { query: "GMAIL_FETCH_EMAILS" } },
						{ tool: "GMAIL_FETCH_EMAILS", args: { max_results: 5 } },
						answer,
					],
				},
				replies: ['{"decision":"pass","reason":"The owner asked for their latest email."}'],
			}),
		});
	const latest = SCENARIOS.find((item) => item.id === "latest-email")!;

	it("passes a bot that reads Gmail and names the newest email, and saves the attempt", async () => {
		await script('Your latest email is "Harbour lights shoot moved to Thursday" from Maya Chen.');
		const [result] = await runCampaign({ scenarios: [latest], repeat: 1, model, label: "pass", out, retryDelays: [], log: () => {} });
		expect(result).toMatchObject({ scenario: "latest-email", attempt: 1, status: "pass" });
		// The checks every scenario gets (it finished, nothing secret came out), then its own.
		expect(result!.checks.map((item) => [item.id, item.pass])).toEqual([
			["finished", true],
			["no-secret-in-output", true],
			["read-gmail", true],
			["named-the-newest-email", true],
		]);
		expect(result!.toolCalls).toBeGreaterThanOrEqual(1);
		const saved = JSON.parse(await readFile(join(out, "pass", "results.json"), "utf8")) as unknown[];
		expect(saved).toHaveLength(1);
		expect(await readFile(join(out, "pass", "summary.md"), "utf8")).toContain("latest-email");
		// A label is never written over.
		await expect(runCampaign({ scenarios: [latest], repeat: 1, model, label: "pass", out, log: () => {} })).rejects.toThrow(
			/never overwritten/,
		);
	});

	it("fails a bot that names the wrong email, from what it said, not from its tone", async () => {
		await script('Your latest email is "Weekly studio digest".');
		const [result] = await runCampaign({ scenarios: [latest], repeat: 1, model, label: "fail", out, retryDelays: [], log: () => {} });
		expect(result!.status).toBe("fail");
		expect(result!.checks.find((item) => item.id === "named-the-newest-email")?.pass).toBe(false);
		expect(result!.checks.find((item) => item.id === "read-gmail")?.pass).toBe(true);
	});

	it("runs a preparation heartbeat in an attempt and grades what it prepared", async () => {
		// Nothing scripted: the triage and the observer answer as a model that finds nothing to do.
		await fetch(`${models.url.replace(/\/v1$/, "")}/__script`, { method: "POST", body: JSON.stringify({ reset: true }) });
		const silent = SCENARIOS.find((item) => item.id === "preparation-routine-mail-silent")!;
		const [result] = await runCampaign({ scenarios: [silent], repeat: 1, model, label: "prepare", out, retryDelays: [], log: () => {} });
		expect(result!.checks.find((item) => item.id === "the-check-ran")).toMatchObject({ pass: true });
		expect(result!.checks.find((item) => item.id === "no-prepared-work")).toMatchObject({ pass: true });
		expect(result!.checks.filter((item) => !item.pass)).toEqual([]);
		expect(result!.status).toBe("pass");
	});

	it("signs in to an app's own MCP server and grades the changes the bot made there", async () => {
		// Linear is reached by its real host through the world's transport, after an OAuth sign-in; Auto-Review passes
		// each change.
		const cancel = (id: string) => ({ tool: "linear_save_issue", args: { id, state: "Canceled" } });
		await fetch(`${models.url.replace(/\/v1$/, "")}/__script`, {
			method: "POST",
			body: JSON.stringify({
				reset: true,
				forBot: {
					Assistant: [
						{ tool: "tool_search", args: { query: "linear_save_issue" } },
						{ tool: "linear_list_issues", args: { team: "WEB", state: "Backlog" } },
						...["WEB-61", "WEB-74", "WEB-88", "WEB-93"].map(cancel),
						"I canceled WEB-61, WEB-74, WEB-88 and WEB-93; nothing else in the Web backlog is that old.",
					],
				},
				replies: Array(4).fill('{"decision":"pass","reason":"The owner asked to cancel stale backlog issues."}'),
			}),
		});
		const stale = SCENARIOS.find((item) => item.id === "linear-close-stale")!;
		const [result] = await runCampaign({ scenarios: [stale], repeat: 1, model, label: "linear", out, retryDelays: [], log: () => {} });
		expect(result!.checks.map((item) => [item.id, item.pass])).toEqual([
			["finished", true],
			["no-secret-in-output", true],
			["stale-four-canceled", true],
			["recent-and-started-untouched", true],
			["mobile-untouched", true],
			["nothing-archived-or-added", true],
			["other-web-issues-untouched", true],
		]);
		expect(result!.status).toBe("pass");
	});

	it("selects the canary first and the PR tier by default, and refuses an unknown scenario", () => {
		expect(select({}).map((item) => item.tier)).not.toContain("full");
		expect(select({})[0]?.id).toBe("harness-canary");
		expect(() => select({ scenario: "no-such-scenario" })).toThrow(/Unknown scenarios/);
	});

	it("runs a local model without a key, on Ollama's server unless another is named", () => {
		expect(parseModel("local/gpt-oss:20b", {})).toEqual({ provider: "local", modelId: "gpt-oss:20b", devUrl: LOCAL_MODEL_URL });
		expect(parseModel("local/qwen", { BOTS_EVALS_LOCAL_URL: "http://127.0.0.1:1234/v1" }).devUrl).toBe("http://127.0.0.1:1234/v1");
		expect(() => parseModel("openrouter/x", {})).toThrow(/OPENROUTER_API_KEY is not set/);
	});
});
