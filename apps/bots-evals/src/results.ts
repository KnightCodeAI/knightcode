// Copyright 2026 n8n GmbH
// Modifications copyright 2026 KnightCode contributors
//
// Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except in compliance with
// the License. You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software distributed under the License is distributed on
// an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the License for the
// specific language governing permissions and limitations under the License.

// What a run saves and how it is scored: one attempt's result with its
// checks, and per scenario pass@1, pass@k (at least one of k passes) and pass^k (all k pass), computed without bias
// from n completed attempts with c passes. Incomplete attempts count neither way.
import type { Capability, FailureClass } from "./scenario.ts";

/** One check's or criterion's outcome. */
export interface CheckResult {
	id: string;
	kind: "check" | "judge";
	criterion?: string;
	na?: boolean;
	aspect: "process" | "outcome";
	failure: FailureClass;
	required: boolean;
	pass: boolean;
	evidence?: string;
}

/** Who an incomplete attempt is down to. */
export type Blame = "agent" | "harness" | "infra";

/** One attempt. */
export interface AttemptResult {
	scenario: string;
	title: string;
	capabilities: Capability[];
	tier: string;
	stance: "regression" | "gap";
	attempt: number;
	model: string;
	task: string;
	status: "pass" | "fail" | "incomplete";
	blame?: Blame;
	error?: string;
	checks: CheckResult[];
	seconds: number;
	toolCalls: number;
	modelCalls: number;
	costUsd: number | null;
	judgeCostUsd: number | null;
	final: string;
	transcript: string;
	groundTruth: string;
}

/** One scenario's scores. */
export interface ScenarioSummary {
	scenario: string;
	title: string;
	stance: "regression" | "gap";
	attempts: number;
	passed: number;
	incomplete: number;
	passAt1: number | null;
	passAtK: number | null;
	passPowK: number | null;
	medianSeconds: number | null;
	costUsd: number | null;
}

/** n choose k, as a float. */
function choose(n: number, k: number): number {
	if (k < 0 || k > n) return 0;
	let value = 1;
	for (let i = 1; i <= k; i++) value = (value * (n - k + i)) / i;
	return value;
}

/** The chance at least one of k attempts passes, from n attempts with c passes; null with fewer than k. */
export function passAtK(n: number, c: number, k: number): number | null {
	if (n < k) return null;
	return 1 - choose(n - c, k) / choose(n, k);
}

/** The chance all k attempts pass, from n attempts with c passes; null with fewer than k. */
export function passPowK(n: number, c: number, k: number): number | null {
	if (n < k) return null;
	return choose(c, k) / choose(n, k);
}

/** The attempt's status from its checks: every required check passed, or not. */
export function statusOf(checks: CheckResult[]): "pass" | "fail" {
	return checks.every((check) => check.pass || !check.required) ? "pass" : "fail";
}

/** Per-scenario scores of `attempts`, with k the repeat count. */
export function summarize(attempts: AttemptResult[], k: number): ScenarioSummary[] {
	const grouped = new Map<string, AttemptResult[]>();
	for (const attempt of attempts) grouped.set(attempt.scenario, [...(grouped.get(attempt.scenario) ?? []), attempt]);
	return [...grouped.values()].map((items) => {
		const completed = items.filter((item) => item.status !== "incomplete");
		const passed = completed.filter((item) => item.status === "pass").length;
		const costs = items.map((item) => item.costUsd);
		const seconds = completed.map((item) => item.seconds).sort((a, b) => a - b);
		return {
			scenario: items[0]!.scenario,
			title: items[0]!.title,
			stance: items[0]!.stance,
			attempts: completed.length,
			passed,
			incomplete: items.length - completed.length,
			passAt1: completed.length ? passed / completed.length : null,
			passAtK: passAtK(completed.length, passed, k),
			passPowK: passPowK(completed.length, passed, k),
			medianSeconds: seconds.length ? seconds[Math.floor((seconds.length - 1) / 2)]! : null,
			costUsd: costs.some((cost) => cost === null) ? null : costs.reduce<number>((total, cost) => total + cost!, 0),
		};
	});
}

/** The mean of the defined values, or null. */
export function mean(values: Array<number | null>): number | null {
	const known = values.filter((value): value is number => value !== null);
	return known.length ? known.reduce((total, value) => total + value, 0) / known.length : null;
}
