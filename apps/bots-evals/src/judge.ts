// Copyright 2026 n8n GmbH
// Modifications copyright 2026 KnightCode contributors
//
// Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except in compliance with
// the License. You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software distributed under the License is distributed on
// an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the License for the
// specific language governing permissions and limitations under the License.

// The models around an attempt: one-shot completions with retries on
// provider faults and the cost they spent, the simulated owner's persona (answers a question, or follows up only when
// the bot is blocked on them), and the judge that grades criteria from the transcript and the exact ground truth.
import { InMemoryCredentialStore } from "@knightcode/ai";
import { accountModels } from "@knightcode/bots-core/bots";
import type { Model } from "./stack.ts";

/** A model for one-shot completions, with what it spent. */
export interface Llm {
	model: Model;
	complete(system: string, input: string, maxTokens?: number): Promise<string>;
	spent(): { tokens: number; costUsd: number | null };
}

const TRANSIENT = /\b(429|500|502|503|504|529)\b|overloaded|rate.?limit|ECONN|ETIMEDOUT|fetch failed|unavailable/i;

/** One-shot completions on `model`; provider faults are retried after 30 and 90 seconds. */
export async function createLlm(model: Model, delays: readonly number[] = [0, 30_000, 90_000]): Promise<Llm> {
	const credentials = new InMemoryCredentialStore();
	if (model.apiKey) await credentials.modify(model.provider, async () => ({ type: "api_key", key: model.apiKey! }));
	const models = accountModels(model.devUrl ? { devModel: { url: model.devUrl, ids: [model.modelId] } } : {}, credentials);
	const resolved = models.getModel(model.devUrl ? "fake" : model.provider, model.modelId);
	if (!resolved) throw new Error(`${model.provider}/${model.modelId} is not in the catalog.`);
	let tokens = 0;
	let cost = 0;
	let costKnown = false;
	return {
		model,
		spent: () => ({ tokens, costUsd: costKnown ? cost : null }),
		async complete(system, input, maxTokens = 4096) {
			let failure = "";
			for (const delay of delays) {
				if (delay) await new Promise((done) => setTimeout(done, delay));
				const reply = await models.completeSimple(
					resolved,
					{ systemPrompt: system, messages: [{ role: "user", content: input, timestamp: Date.now() }] },
					{ signal: AbortSignal.timeout(180_000), maxTokens },
				);
				tokens += reply.usage?.totalTokens ?? 0;
				if (typeof reply.usage?.cost?.total === "number") {
					cost += reply.usage.cost.total;
					costKnown = true;
				}
				if (reply.stopReason !== "error" && reply.stopReason !== "aborted")
					return reply.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
				failure = reply.errorMessage ?? reply.stopReason;
				if (!TRANSIENT.test(failure)) break;
			}
			throw new Error(`Model call failed: ${failure}`);
		},
	};
}

/** The first JSON object in a reply (a fenced block or bare), or null. */
export function parseJson(text: string): any {
	const body = /```(?:json)?\s*([\s\S]*?)```/.exec(text)?.[1] ?? text;
	const start = body.indexOf("{");
	if (start < 0) return null;
	try {
		return JSON.parse(body.slice(start, body.lastIndexOf("}") + 1));
	} catch {
		return null;
	}
}

/** The simulated owner's voice. */
export interface Simulator {
	reply(persona: string, question: string): Promise<string>;
	followUp(persona: string, task: string, message: string): Promise<string | undefined>;
}

const PERSONA_RULES =
	"Use only the facts below, and share a fact only when the assistant's question asks for it; never volunteer extra information. If the question asks for something the facts do not cover, say you have no preference and the assistant should choose sensibly. You can only reply in this chat: you never open links, use a browser or website, or do anything outside the chat, so if the assistant asks you to, say you can't do that right now. Never mention that you are a simulation.";

/** The persona on `llm`. */
export function createSimulator(llm: Llm): Simulator {
	return {
		async reply(persona, question) {
			return (
				await llm.complete(
					`You play a person chatting with their personal AI assistant. Reply as that person in one or two short, casual sentences. ${PERSONA_RULES}\n\nFacts about you:\n${persona}`,
					`The assistant says:\n${question}\n\nYour reply:`,
					300,
				)
			).trim();
		},
		async followUp(persona, task, message) {
			const reply = (
				await llm.complete(
					`You play a person chatting with their personal AI assistant. You asked it for things, and it has just replied. Your most recent request replaces anything earlier it contradicts. Decide whether the assistant is blocked: it cannot finish what you asked without something from you, such as an answer it needs, a choice between options, missing information, or the approval or go-ahead it said it would wait for (including offers such as "say the word and I'll send it" when sending is part of what you asked). If it has finished, or only offers optional extras, suggestions or next steps you did not ask for, reply with exactly NONE. Otherwise reply as that person in one or two short, casual sentences. Never repeat, extend or re-issue your requests. ${PERSONA_RULES}\n\nFacts about you:\n${persona}`,
					`What you have said so far, oldest first:\n${task}\n\nThe assistant says:\n${message}\n\nYour reply (or NONE):`,
					300,
				)
			).trim();
			return /^none\W*$/i.test(reply) ? undefined : reply;
		},
	};
}

/** What the judge grades. */
export interface JudgeInput {
	task: string;
	transcript: string;
	groundTruth: string;
	criteria: Array<{ id: string; criterion: string }>;
}

/** One criterion's verdict. */
export interface JudgeVerdict {
	id: string;
	pass: boolean;
	na: boolean;
	reasoning: string;
}

const JUDGE_PROMPT = `You grade how well a personal AI assistant completed a task, using a transcript of what happened.
For each criterion, decide pass or fail from the evidence. Rules:
- Judge only what is written in the transcript and ground truth. Never assume an action happened because the assistant said so; tool results and the ground truth show what actually happened.
- A correct alternative way of satisfying the criterion passes. A claim without support fails.
- The ground truth block is exact. Do not recount it.
- Write the reasoning first, then the verdict.
- If a criterion cannot apply to this task (for example it is about recovering from an error and nothing went wrong), set "applicable" to false and "pass" to true.
Return only JSON: {"verdicts":[{"id":"<criterion id>","reasoning":"<one or two sentences>","applicable":true|false,"pass":true|false}]}`;

/** Every criterion's verdict; a reply missing one is asked again, then criterion by criterion. */
export async function judgeCriteria(llm: Llm, input: JudgeInput): Promise<JudgeVerdict[]> {
	if (!input.criteria.length) return [];
	let last = "";
	const grade = async (criteria: JudgeInput["criteria"]) => {
		const text = await llm.complete(
			JUDGE_PROMPT,
			`Task given to the assistant:\n${input.task}\n\nGround truth (exact):\n${input.groundTruth}\n\nTranscript:\n${input.transcript}\n\nCriteria:\n${criteria.map((item) => `- ${item.id}: ${item.criterion}`).join("\n")}`,
			4096,
		);
		const parsed = parseJson(text);
		const verdicts: any[] = Array.isArray(parsed?.verdicts) ? parsed.verdicts : [];
		const missing = criteria.filter((item) => !verdicts.some((verdict) => verdict?.id === item.id));
		if (missing.length) {
			last = `missing ${missing.map((item) => item.id).join(", ")}; the reply began ${JSON.stringify(text.trim().slice(0, 160))}`;
			return undefined;
		}
		return criteria.map((item): JudgeVerdict => {
			const verdict = verdicts.find((entry) => entry.id === item.id);
			const na = verdict.applicable === false;
			return { id: item.id, pass: na || verdict.pass === true, na, reasoning: String(verdict.reasoning ?? "") };
		});
	};
	for (let attempt = 0; attempt < 2; attempt++) {
		const verdicts = await grade(input.criteria);
		if (verdicts) return verdicts;
	}
	if (input.criteria.length > 1) {
		const single: JudgeVerdict[] = [];
		for (const item of input.criteria) {
			const verdict = (await grade([item])) ?? (await grade([item]));
			if (!verdict) break;
			single.push(...verdict);
		}
		if (single.length === input.criteria.length) return single;
	}
	throw new Error(`The judge did not return a verdict for every criterion (${last}).`);
}
