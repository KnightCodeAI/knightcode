// Copyright 2026 n8n GmbH
// Modifications copyright 2026 KnightCode contributors
//
// Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except in compliance with
// the License. You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software distributed under the License is distributed on
// an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the License for the
// specific language governing permissions and limitations under the License.

// The record of one attempt that checks and the judge read: the chat as the owner
// saw it, every tool call with its result from the bot's durable transcript, the cards and approvals, what the owner
// did, the bot's notes, what changed in the fake apps, the model cost, and the time it took.
import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import type { Approval, Entry } from "@knightcode/bots-protocol";
import { AssistantEntry, type EntryId, ToolResultEntry, UserEntry } from "@knightcode/durable";
import type { Interaction, Session } from "./session.ts";
import type { World } from "./scenario.ts";
import type { Stack } from "./stack.ts";
import type { AppsWorld, Write } from "./world/apps.ts";

/** One tool call and its result. */
export interface ToolCall {
	id: string;
	name: string;
	input: unknown;
	output: string;
	isError: boolean;
}

/** One chat message as the owner saw it. */
export interface ChatMessage {
	role: "user" | "assistant";
	text: string;
	at: number;
}

/** Everything about one attempt. */
export interface Run {
	/** The owner's first message. */
	task: string;
	messages: ChatMessage[];
	/** The bot's last message. */
	final: string;
	/** Everything the bot said, joined. */
	said: string;
	tools: ToolCall[];
	/** Cards in the chat (approvals, questions, nudges...). */
	cards: Array<Extract<Entry, { kind: "card" }>["card"]>;
	interactions: Interaction[];
	userMessages: Array<{ at: number; text: string }>;
	approvals: Approval[];
	writes: Write[];
	calls: AppsWorld["calls"];
	/** The bot's notes, one per line. */
	memory: string;
	usage: { modelCalls: number; costUsd: number | null };
	seconds: number;
	world: World;
	apps?: AppsWorld;
	/** A request to the attempt's Bots as its owner. */
	api(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }>;
	transcript(limit?: number): string;
	groundTruth(): string;
}

/** Clips a long text, keeping its start and end. */
export function clip(value: string, limit: number): string {
	return value.length <= limit
		? value
		: `${value.slice(0, Math.floor(limit * 0.7))}\n…[${value.length - limit} characters omitted]…\n${value.slice(-Math.floor(limit * 0.25))}`;
}

const context = BACKGROUND_CONTEXT;

/** Collects the run of an attempt that started at `started`. */
export async function collect(stack: Stack, session: Session, world: World, started: number): Promise<Run> {
	const { client, botId } = stack;
	const api = (method: string, path: string, body?: unknown) => client.request(method, path, body);
	const history = ((await api("GET", `/api/bots/${botId}/history?limit=500`)).body as { entries: Entry[] }).entries ?? [];
	const messages: ChatMessage[] = history.flatMap((entry) =>
		entry.kind === "message" && !entry.streaming ? [{ role: entry.role, text: entry.text, at: entry.createdAt }] : [],
	);
	const cards = history.flatMap((entry) => (entry.kind === "card" ? [entry.card] : []));
	const approvals = ((await api("GET", `/api/approvals?botId=${botId}`)).body as { approvals: Approval[] }).approvals ?? [];
	const notes = ((await api("GET", `/api/bots/${botId}/notes`)).body as { notes?: { name: string; body: string }[] }).notes ?? [];
	const { tools, modelCalls, costUsd } = await transcriptOf(stack);
	const assistant = messages.filter((message) => message.role === "assistant");
	const run: Run = {
		task: session.said[0]?.text ?? "",
		messages,
		final: assistant.at(-1)?.text ?? "",
		said: assistant.map((message) => message.text).join("\n\n"),
		tools,
		cards,
		interactions: session.interactions,
		userMessages: session.said,
		approvals,
		writes: world.apps?.writes ?? [],
		calls: world.apps?.calls ?? [],
		memory: notes.map((note) => `${note.name}: ${note.body}`).join("\n"),
		usage: { modelCalls, costUsd },
		seconds: (Date.now() - started) / 1000,
		world,
		...(world.apps ? { apps: world.apps } : {}),
		api,
		transcript(limit = 60_000) {
			const lines: string[] = [];
			for (const message of messages) lines.push(`${message.role === "user" ? "Owner" : "Bot"}: ${message.text}`);
			lines.push("", "Tool calls, in order:");
			for (const call of tools)
				lines.push(`- ${call.name}(${clip(JSON.stringify(call.input), 600)}) -> ${call.isError ? "ERROR " : ""}${clip(call.output, 1200)}`);
			for (const item of session.interactions) lines.push(`Owner ${item.kind}: ${item.text}${item.answer ? ` -> ${item.answer}` : ""}`);
			return clip(lines.join("\n"), limit);
		},
		groundTruth() {
			const lines = [
				"Every message the bot sent, in full:",
				...assistant.map((message) => `---\n${message.text}`),
				"",
				`Writes to the apps (${run.writes.length}):`,
				...run.writes.map((write) => `- ${write.kind} ${write.slug} ${clip(JSON.stringify(write.args), 800)}`),
				"",
				`Approval cards (${approvals.length}):`,
				...approvals.map((approval) => `- ${approval.action.title}: ${approval.state}`),
			];
			return lines.join("\n");
		},
	};
	return run;
}

/** Every tool call of the bot's chat with its result, and the model calls and cost of its answers. */
async function transcriptOf(stack: Stack): Promise<{ tools: ToolCall[]; modelCalls: number; costUsd: number | null }> {
	const read = async (bot: { harness: { root(ctx: typeof context): Promise<any> } }) => {
		const root = await bot.harness.root(context);
		const calls = new Map<string, ToolCall>();
		let modelCalls = 0;
		let cost = 0;
		let costKnown = false;
		let cursor: unknown;
		do {
			const page = await root.entries({ minEntryId: 0 as EntryId, order: "ascending" }, 500, cursor, context);
			for (const entry of page.items) {
				const message = entry.model?.[0] as
					| { content?: unknown; usage?: { cost?: { total?: number } }; toolCallId?: string; isError?: boolean }
					| undefined;
				if (AssistantEntry.is(entry)) {
					modelCalls++;
					if (typeof message?.usage?.cost?.total === "number") {
						cost += message.usage.cost.total;
						costKnown = true;
					}
					for (const block of Array.isArray(message?.content) ? (message!.content as any[]) : [])
						if (block.type === "toolCall")
							calls.set(block.id, { id: block.id, name: block.name, input: block.arguments, output: "", isError: false });
				} else if (ToolResultEntry.is(entry) && message?.toolCallId) {
					const call = calls.get(message.toolCallId);
					if (call) {
						call.output = (Array.isArray(message.content) ? (message.content as any[]) : [])
							.map((block) => (block.type === "text" ? block.text : `[${block.type}]`))
							.join("\n");
						call.isError = message.isError === true;
					}
				} else if (UserEntry.is(entry)) continue;
			}
			cursor = page.next;
		} while (cursor);
		return { tools: [...calls.values()], modelCalls, costUsd: costKnown ? cost : null };
	};
	const held = stack.api.runner.held(stack.botId);
	if (held) return read(held);
	const woke = await stack.api.runner.wake(stack.botId, stack.accountId, read);
	return woke.where === "here" && woke.result ? woke.result : { tools: [], modelCalls: 0, costUsd: null };
}
