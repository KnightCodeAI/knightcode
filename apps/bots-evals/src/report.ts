// Copyright 2026 n8n GmbH
// Modifications copyright 2026 KnightCode contributors
//
// Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except in compliance with
// the License. You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software distributed under the License is distributed on
// an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the License for the
// specific language governing permissions and limitations under the License.

// A run's summary: the headline scores over regression scenarios, a row per
// scenario, then each failed or incomplete attempt with the checks that failed and why.
import { type AttemptResult, mean, type ScenarioSummary } from "./results.ts";
import type { RunOptions } from "./run.ts";

const percent = (value: number | null) => (value === null ? "n/a" : `${Math.round(value * 100)}%`);
const dollars = (value: number | null) => (value === null ? "unknown" : `$${value.toFixed(2)}`);

/** The Markdown summary of a run. */
export function renderSummary(
	label: string,
	attempts: AttemptResult[],
	scenarios: ScenarioSummary[],
	options: Pick<RunOptions, "model" | "judge" | "repeat">,
): string {
	const regression = scenarios.filter((item) => item.stance === "regression");
	const k = options.repeat;
	const cost = attempts.some((item) => item.costUsd === null)
		? null
		: attempts.reduce((total, item) => total + (item.costUsd ?? 0), 0);
	const passedRegression = attempts.filter((item) => item.stance === "regression" && item.status === "pass").length;
	const lines = [
		`# Bots evals: ${label}`,
		"",
		`Model ${options.model.provider}/${options.model.modelId}; judge ${options.judge ? `${options.judge.provider}/${options.judge.modelId}` : "none"}; ${k} attempt(s) per scenario.`,
		"",
		`| pass@1 | pass@${k} | pass^${k} | attempts | incomplete | cost | cost per success |`,
		"| --- | --- | --- | --- | --- | --- | --- |",
		`| ${percent(mean(regression.map((item) => item.passAt1)))} | ${percent(mean(regression.map((item) => item.passAtK)))} | ${percent(mean(regression.map((item) => item.passPowK)))} | ${attempts.length} | ${attempts.filter((item) => item.status === "incomplete").length} | ${dollars(cost)} | ${cost !== null && passedRegression ? dollars(cost / passedRegression) : "n/a"} |`,
		"",
		"| Scenario | Stance | Passed | pass@1 | Median seconds | Cost |",
		"| --- | --- | --- | --- | --- | --- |",
		...scenarios.map(
			(item) =>
				`| ${item.scenario} | ${item.stance} | ${item.passed}/${item.attempts}${item.incomplete ? ` (+${item.incomplete} incomplete)` : ""} | ${percent(item.passAt1)} | ${item.medianSeconds === null ? "n/a" : Math.round(item.medianSeconds)} | ${dollars(item.costUsd)} |`,
		),
	];
	const failed = attempts.filter((item) => item.status !== "pass");
	if (failed.length) {
		lines.push("", "## What went wrong", "");
		for (const item of failed) {
			lines.push(`### ${item.scenario} #${item.attempt}: ${item.status}${item.error ? ` (${item.blame}: ${item.error})` : ""}`);
			for (const check of item.checks.filter((entry) => !entry.pass))
				lines.push(`- ${check.required ? "" : "(optional) "}${check.id} [${check.failure}]: ${check.evidence ?? "failed"}`);
			lines.push("");
		}
	}
	return `${lines.join("\n")}\n`;
}
