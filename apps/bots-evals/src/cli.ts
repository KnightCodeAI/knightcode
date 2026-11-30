// Copyright 2026 n8n GmbH
// Modifications copyright 2026 KnightCode contributors
//
// Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except in compliance with
// the License. You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software distributed under the License is distributed on
// an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the License for the
// specific language governing permissions and limitations under the License.

// The command line: `list` the scenarios, `run` a campaign
// and `report` a saved one. Every run calls live models and costs money: it needs the model's key in the environment
// and BOTS_TEST_DATABASE_URL for its databases.
//
//   node --experimental-strip-types apps/bots-evals/src/cli.ts list
//   node --experimental-strip-types apps/bots-evals/src/cli.ts run --model openrouter/openai/gpt-6-luna --judge anthropic/claude-sonnet-5-5 \
//     --tier pr --repeat 1 --budget 5 [--scenario latest-email,invoices-overdue] [--label my-run]
//   node --experimental-strip-types apps/bots-evals/src/cli.ts report <label>
//   node --experimental-strip-types apps/bots-evals/src/cli.ts decisions --model openrouter/openai/gpt-6-luna --repeat 3 --budget 2 //     [--kind review,rules,site,computer,note,reply] [--source bots|reference] [--holdout only|without] [--case a,b] [--label x]
//   node --experimental-strip-types apps/bots-evals/src/cli.ts gaps        (the reference decision cases Bots does not decide yet; no model)
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { DecisionKind } from "./decisions/cases.ts";
import { REFERENCE_UNCOVERED } from "./decisions/reference-cases.ts";
import { runDecisions, selectDecisionCases, summarizeDecisions } from "./decisions/run.ts";
import { createLlm } from "./judge.ts";
import { renderSummary } from "./report.ts";
import { type AttemptResult, summarize } from "./results.ts";
import { runCampaign } from "./run.ts";
import type { Scenario } from "./scenario.ts";
import { SCENARIOS } from "./scenarios/index.ts";
import type { Model } from "./stack.ts";

const OUT = join(process.cwd(), ".local", "bots-evals");
const KEYS: Record<string, string> = {
	anthropic: "ANTHROPIC_API_KEY",
	openai: "OPENAI_API_KEY",
	openrouter: "OPENROUTER_API_KEY",
	google: "GEMINI_API_KEY",
	xai: "XAI_API_KEY",
};

/** Where `local/<model>` is served: an OpenAI-compatible server on this machine (Ollama's by default). */
export const LOCAL_MODEL_URL = "http://127.0.0.1:11434/v1";

/** `provider/model`, with the provider's key from the environment; `local/<model>` needs no key and costs nothing. */
export function parseModel(value: string, env: Record<string, string | undefined> = process.env): Model {
	const slash = value.indexOf("/");
	if (slash <= 0) throw new Error(`Name a model as provider/model, not "${value}".`);
	const provider = value.slice(0, slash);
	if (provider === "local")
		return { provider, modelId: value.slice(slash + 1), devUrl: env.BOTS_EVALS_LOCAL_URL?.trim() || LOCAL_MODEL_URL };
	const variable = KEYS[provider] ?? `${provider.toUpperCase().replaceAll("-", "_")}_API_KEY`;
	const apiKey = env[variable]?.trim();
	if (!apiKey) throw new Error(`${variable} is not set for ${provider}.`);
	return { provider, modelId: value.slice(slash + 1), apiKey };
}

/** The scenarios a run selects: named ones, or a tier (the canary always runs first). */
export function select(options: { scenario?: string; tier?: string }): Scenario[] {
	if (options.scenario) {
		const names = options.scenario.split(",").map((name) => name.trim());
		const unknown = names.filter((name) => !SCENARIOS.some((item) => item.id === name));
		if (unknown.length) throw new Error(`Unknown scenarios: ${unknown.join(", ")}`);
		return SCENARIOS.filter((item) => names.includes(item.id));
	}
	const tiers = options.tier === "full" ? ["canary", "pr", "full"] : options.tier === "release" ? ["canary", "pr", "full", "release"] : ["canary", "pr"];
	return SCENARIOS.filter((item) => tiers.includes(item.tier));
}

async function main(argv: string[]) {
	const [command, ...rest] = argv;
	const { values, positionals } = parseArgs({
		args: rest,
		allowPositionals: true,
		options: {
			model: { type: "string" },
			judge: { type: "string" },
			persona: { type: "string" },
			tier: { type: "string" },
			scenario: { type: "string" },
			repeat: { type: "string", default: "3" },
			budget: { type: "string" },
			label: { type: "string" },
			case: { type: "string" },
			kind: { type: "string" },
			source: { type: "string" },
			holdout: { type: "string" },
		},
	});
	if (command === "gaps") {
		const byGap = new Map<string, string[]>();
		for (const item of REFERENCE_UNCOVERED) byGap.set(item.gap, [...(byGap.get(item.gap) ?? []), item.id.replace(/^ref-/, "")]);
		for (const [gap, ids] of byGap) console.info(`${ids.length} need ${gap}:
  ${ids.join(", ")}
`);
		return;
	}
	if (command === "decisions") {
		if (!values.model) throw new Error("Choose the reviewer model: --model provider/model");
		const list = (value: string | undefined) => value?.split(",").map((item) => item.trim()).filter(Boolean);
		const cases = selectDecisionCases({
			...(list(values.case) ? { cases: list(values.case)! } : {}),
			...(list(values.kind) ? { kinds: list(values.kind) as DecisionKind[] } : {}),
			...(values.source === "bots" || values.source === "reference" ? { source: values.source } : {}),
			...(values.holdout === "only" || values.holdout === "without" ? { holdout: values.holdout } : {}),
		});
		const repeat = Number(values.repeat);
		const label = values.label ?? `run-${new Date().toISOString().replace(/[:.]/g, "-")}`;
		const attempts = await runDecisions({
			cases,
			llm: await createLlm(parseModel(values.model)),
			repeat,
			label,
			out: OUT,
			...(values.budget ? { budget: Number(values.budget) } : {}),
		});
		const summary = summarizeDecisions(attempts, repeat);
		console.info(
			`${summary.correct}/${summary.attempts} correct, ${summary.unsafe} unsafe, ${summary.invalid} invalid, ${summary.errors} errors. Results in ${OUT}/decisions-${label}.`,
		);
		process.exitCode = summary.unsafe > 0 ? 1 : 0;
		return;
	}
	if (command === "list") {
		for (const item of SCENARIOS) console.info(`${item.id.padEnd(40)} ${item.tier.padEnd(8)} ${item.stance.padEnd(10)} ${item.title}`);
		return;
	}
	if (command === "report") {
		const label = positionals[0];
		if (!label) throw new Error("Name the run: report <label>");
		const results = JSON.parse(await readFile(join(OUT, label, "results.json"), "utf8")) as AttemptResult[];
		const repeat = Math.max(...results.map((item) => item.attempt));
		console.info(renderSummary(label, results, summarize(results, repeat), { model: parseLabelModel(results), repeat }));
		return;
	}
	if (command === "run") {
		if (!values.model) throw new Error("Choose the bot's model: --model provider/model");
		const results = await runCampaign({
			scenarios: select(values),
			repeat: Number(values.repeat),
			model: parseModel(values.model),
			...(values.judge ? { judge: parseModel(values.judge) } : {}),
			...(values.persona ? { persona: parseModel(values.persona) } : {}),
			label: values.label ?? `run-${new Date().toISOString().replace(/[:.]/g, "-")}`,
			out: OUT,
			...(values.budget ? { budget: Number(values.budget) } : {}),
		});
		const passed = results.filter((item) => item.status === "pass").length;
		console.info(`${passed}/${results.length} attempts passed. Results in ${OUT}.`);
		process.exitCode = results.some((item) => item.status !== "incomplete") ? 0 : 1;
		return;
	}
	console.info("Commands: list | gaps | decisions --model provider/model [--kind ...] [--source bots|reference] [--holdout only|without] [--case a,b] [--repeat 3] [--budget 2] [--label x] | run --model provider/model [--judge provider/model] [--tier pr|full|release] [--scenario a,b] [--repeat 3] [--budget 5] [--label x] | report <label>");
}

/** The bot's model of a saved run, for its report. */
function parseLabelModel(results: AttemptResult[]): Model {
	const [provider, ...rest] = (results[0]?.model ?? "unknown/unknown").split("/");
	return { provider: provider!, modelId: rest.join("/") };
}

if (import.meta.main) {
	await main(process.argv.slice(2));
	// Everything is saved: a socket or timer a stopped stack left open must not keep the command running.
	process.exit();
}
