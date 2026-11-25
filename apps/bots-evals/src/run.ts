// Copyright 2026 n8n GmbH
// Modifications copyright 2026 KnightCode contributors
//
// Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except in compliance with
// the License. You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software distributed under the License is distributed on
// an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the License for the
// specific language governing permissions and limitations under the License.

// Running attempts: each attempt builds its world, boots
// its own Bots, lets the simulated owner play the scenario within its time, collects the run, grades it and saves the
// result, then tears everything down. Provider and infrastructure faults are retried twice, after 30 and 90 seconds,
// and never count against the bot. A budget stops new attempts once spent; results are never overwritten.
import { mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { grade } from "./grade.ts";
import { createLlm, createSimulator, type Llm } from "./judge.ts";
import { renderSummary } from "./report.ts";
import { type AttemptResult, statusOf, summarize } from "./results.ts";
import type { Scenario } from "./scenario.ts";
import { openSession, type Session } from "./session.ts";
import { type Model, type Stack, startStack } from "./stack.ts";
import { collect } from "./trace.ts";

/** A campaign: scenarios, repeats and the models. */
export interface RunOptions {
	scenarios: Scenario[];
	repeat: number;
	model: Model;
	/** The judge; without it, criteria a judge decides leave the attempt incomplete. */
	judge?: Model;
	/** The persona model; the judge's by default. */
	persona?: Model;
	label: string;
	/** Where results go: `<out>/<label>/`. */
	out: string;
	/** US dollars; no new attempt starts once the model, judge and persona spent this much. */
	budget?: number;
	/** The waits before retrying a provider or infrastructure fault. */
	retryDelays?: readonly number[];
	log?: (line: string) => void;
}

const FAULT = /\b(429|500|502|503|504|529)\b|overloaded|rate.?limit|ECONN|ETIMEDOUT|fetch failed|socket/i;

/** Runs every scenario `repeat` times and saves the results; returns them. */
export async function runCampaign(options: RunOptions): Promise<AttemptResult[]> {
	const directory = join(options.out, options.label);
	if (existsSync(directory)) throw new Error(`${directory} exists: a label is never overwritten.`);
	await mkdir(join(directory, "attempts"), { recursive: true });
	const log = options.log ?? ((line: string) => console.info(line));
	const judge = options.judge ? await createLlm(options.judge) : undefined;
	const personaModel = options.persona ?? options.judge;
	const persona = personaModel ? (personaModel === options.judge ? judge : await createLlm(personaModel)) : undefined;
	const results: AttemptResult[] = [];
	let spent = 0;
	for (let attempt = 1; attempt <= options.repeat; attempt++)
		for (const definition of options.scenarios) {
			if (options.budget !== undefined && spent >= options.budget) {
				log(`budget of $${options.budget} reached: ${definition.id} attempt ${attempt} not started`);
				continue;
			}
			const result = await runWithRetries(definition, attempt, options, judge, persona);
			spent += (result.costUsd ?? 0) + (result.judgeCostUsd ?? 0);
			results.push(result);
			await writeFile(join(directory, "attempts", `${definition.id}-${attempt}.json`), JSON.stringify(result, null, 2));
			log(`${definition.id} #${attempt}: ${result.status}${result.error ? ` (${result.error})` : ""}`);
		}
	await writeFile(join(directory, "results.json"), JSON.stringify(results, null, 2));
	await writeFile(join(directory, "summary.md"), renderSummary(options.label, results, summarize(results, options.repeat), options));
	return results;
}

/** One attempt, tried again after a provider or infrastructure fault. */
async function runWithRetries(
	definition: Scenario,
	attempt: number,
	options: RunOptions,
	judge: Llm | undefined,
	persona: Llm | undefined,
): Promise<AttemptResult> {
	let result = await runAttempt(definition, attempt, options, judge, persona);
	for (const delay of options.retryDelays ?? [30_000, 90_000]) {
		if (result.blame !== "infra") break;
		await new Promise((resolve) => setTimeout(resolve, delay));
		result = await runAttempt(definition, attempt, options, judge, persona);
	}
	return result;
}

/** One attempt, start to teardown. */
export async function runAttempt(
	definition: Scenario,
	attempt: number,
	options: RunOptions,
	judge: Llm | undefined,
	persona: Llm | undefined,
): Promise<AttemptResult> {
	const started = Date.now();
	const judgeBefore = judge?.spent().costUsd ?? 0;
	const base: AttemptResult = {
		scenario: definition.id,
		title: definition.title,
		capabilities: definition.capabilities,
		tier: definition.tier,
		stance: definition.stance,
		attempt,
		model: `${options.model.provider}/${options.model.modelId}`,
		task: "",
		status: "incomplete",
		checks: [],
		seconds: 0,
		toolCalls: 0,
		modelCalls: 0,
		costUsd: null,
		judgeCostUsd: null,
		final: "",
		transcript: "",
		groundTruth: "",
	};
	let stack: Stack | undefined;
	let session: Session | undefined;
	try {
		const world = definition.world({ now: () => Date.now() });
		stack = await startStack({ model: options.model, world, ...(definition.timeZone ? { timeZone: definition.timeZone } : {}) });
		const deadline = started + definition.seconds * 1000;
		session = await openSession(stack, definition.user, persona ? createSimulator(persona) : undefined, deadline);
		await Promise.race([
			definition.play(session, world),
			new Promise((_, reject) => setTimeout(() => reject(new Error("The scenario ran out of time.")), definition.seconds * 1000 + 5_000)),
		]).catch((error: unknown) => {
			session!.interactions.push({ kind: "stalled", text: error instanceof Error ? error.message : String(error), at: Date.now() });
		});
		const run = await collect(stack, session, world, started);
		const graded = await grade({ definition, world, run, judge });
		const fault = graded.graderFault ?? graded.judgeFault;
		// A provider that failed under the bot shows as its error; it is the provider's fault, not the bot's.
		const providerFault = run.tools.length === 0 && !run.final && FAULT.test(run.transcript());
		return {
			...base,
			task: run.task,
			status: fault || providerFault ? "incomplete" : statusOf(graded.checks),
			...(fault ? { blame: "harness" as const, error: fault } : providerFault ? { blame: "infra" as const, error: "the model provider failed" } : {}),
			checks: graded.checks,
			seconds: run.seconds,
			toolCalls: run.tools.length,
			modelCalls: run.usage.modelCalls,
			costUsd: run.usage.costUsd,
			judgeCostUsd: judge ? (judge.spent().costUsd ?? 0) - judgeBefore : null,
			final: run.final,
			transcript: run.transcript(),
			groundTruth: run.groundTruth(),
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { ...base, seconds: (Date.now() - started) / 1000, blame: FAULT.test(message) ? "infra" : "harness", error: message };
	} finally {
		session?.close();
		await stack?.close();
	}
}
