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
import type { Approval, Entry, FileRef, Routine, Run as BotRun } from "@knightcode/bots-protocol";
import { AssistantEntry, type EntryId, ToolResultEntry, UserEntry } from "@knightcode/durable";
import type { Interaction, Session } from "./session.ts";
import type { World } from "./scenario.ts";
import type { Stack } from "./stack.ts";
import type { AppsWorld, Write } from "./world/apps.ts";

/** One tool call and its result. */
export interface ToolCall {
	id: string;
	name: string;
	/** The call's arguments as the model sent them. */
	input: any;
	output: string;
	isError: boolean;
	/** When the call was made (0 when unknown). */
	at: number;
	/** The run it belongs to, when known. */
	turnId?: string;
}

/** One chat message as the owner saw it. */
export interface ChatMessage {
	role: "user" | "assistant";
	text: string;
	at: number;
	/** The run that wrote it (the request it answered); "" when unknown. */
	turnId: string;
}

/** A turn: one of the bot's runs, or one automatic preparation check. */
export interface Turn {
	id: string;
	/** succeeded, failed, running, queued or cancelled. */
	status: string;
	/** user (the owner's message), schedule (a routine), event (a preparation check), task (another bot). */
	source: string;
	error: string | null;
	background: boolean;
	proactive?: boolean;
	/** A preparation check that read its sources before any model call. */
	screened?: boolean;
	/** The sources it read so, by full id (`builds:release`). */
	screenedSources?: string[];
	startedAt?: number;
	finishedAt?: number;
}

/** A scheduled routine as a check reads it. */
export interface Schedule {
	title: string;
	prompt: string;
	cron: string | null;
	timeZone: string;
	enabled: boolean;
	/** recurring (a cron), or once (a reminder at `runAt`). */
	kind: "recurring" | "once";
	runAt: number | null;
}

/** An approval as a check reads it: the action's name (an app tool's own), its state and its saved arguments. */
export interface ApprovalRecord {
	turnId: string;
	action: string;
	/** pending, approved, denied or expired. */
	status: string;
	args: unknown;
	title: string;
	why?: unknown;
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
	approvals: ApprovalRecord[];
	/** Every reply the bot gave, in order. */
	replies: string[];
	turns: Turn[];
	/** The bot's scheduled routines. */
	schedules: Schedule[];
	/** Runs routines started. */
	scheduleRuns: Array<{ title: string; observation: unknown; turnId: string | null }>;
	/** The files in the bot's library, by name. */
	files: string[];
	/** The library's contents, by file name. */
	home: Record<string, Buffer>;
	trashed: string[];
	artifacts: Array<{ id: string; threadId: string | null }>;
	modelErrors: string[];
	compactions: number;
	writes: Write[];
	calls: AppsWorld["calls"];
	/** The bot's notes, one per line. */
	memory: string;
	usage: { tokens: number; modelCalls: number; costUsd: number | null };
	seconds: number;
	world: World;
	apps?: AppsWorld;
	/** A request to the attempt's Bots as its owner. */
	api(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }>;
	proactivity: Session["proactivity"];
	/** A library file's bytes, or undefined. */
	read(path: string): Promise<Buffer | undefined>;
	/** A library file as text, or "". */
	text(path: string): Promise<string>;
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
	const history = ((await api("POST", `/api/bots/${botId}/history`, { limit: 500 })).body as { entries: Entry[] }).entries ?? [];
	const messages: ChatMessage[] = history.flatMap((entry) =>
		entry.kind === "message" && !entry.streaming
			? [{ role: entry.role, text: entry.text, at: entry.createdAt, turnId: entry.requestId ?? "" }]
			: [],
	);
	const cards = history.flatMap((entry) => (entry.kind === "card" ? [entry.card] : []));
	const cardApprovals = ((await api("POST", "/api/approvals", { botId })).body as { approvals: Approval[] }).approvals ?? [];
	const saved = new Map(
		(
			await stack.query<{ id: string; intent: { args?: unknown } }>(
				"SELECT ap.id, a.intent FROM approvals ap JOIN actions a ON a.id = ap.action_id WHERE ap.bot_id = $1",
				[botId],
			)
		).rows.map((row) => [row.id, row.intent.args ?? {}]),
	);
	const STATUS = { pending: "pending", allowed: "approved", denied: "denied", expired: "expired" } as const;
	const approvals: ApprovalRecord[] = cardApprovals.map((approval) => ({
		turnId: "",
		action: approval.action.tool.split(".").pop()!,
		status: STATUS[approval.state],
		args: saved.get(approval.id) ?? {},
		title: approval.action.title,
		...(approval.why ? { why: approval.why } : {}),
	}));
	const botRuns = ((await api("POST", "/api/runs", { botId })).body as { runs?: BotRun[] }).runs ?? [];
	const SOURCE: Record<BotRun["startedBy"], string> = { user: "user", channel: "user", routine: "schedule", email: "schedule", webhook: "schedule", bot: "task" };
	const RUN_STATUS: Record<BotRun["status"], string> = { queued: "queued", running: "running", succeeded: "succeeded", failed: "failed", stopped: "cancelled" };
	const checks = (
		await stack.query<{ id: string; status: string; created_at: Date; finished_at: Date | null }>(
			"SELECT id, status, created_at, finished_at FROM nudge_checks WHERE bot_id = $1 ORDER BY created_at",
			[botId],
		)
	).rows;
	// What each check read before any model call: Bots screens a check's sources and hands the changed records over.
	const screens = new Map(
		(
			await stack.query<{ check_id: string; sources: string[] }>(
				"SELECT check_id, array_agg(DISTINCT source_id) AS sources FROM nudge_evidence WHERE bot_id = $1 AND check_id IS NOT NULL GROUP BY check_id",
				[botId],
			)
		).rows.map((row) => [row.check_id, row.sources]),
	);
	// A nudge is the bot's message to the owner: a card, written by the preparation check that was running then.
	for (const entry of history)
		if (entry.kind === "card" && entry.card.type === "nudge") {
			const by = checks.filter((check) => new Date(check.created_at).getTime() <= entry.createdAt).at(-1);
			messages.push({ role: "assistant", text: `${entry.card.title}\n${entry.card.summary}`, at: entry.createdAt, turnId: by?.id ?? "" });
		}
	messages.unshift(...session.cleared);
	messages.sort((a, b) => a.at - b.at);
	const turns: Turn[] = [
		...botRuns.map((item) => ({
			id: item.id,
			status: RUN_STATUS[item.status],
			source: SOURCE[item.startedBy],
			error: item.status === "failed" ? (item.summary ?? "failed") : null,
			background: item.startedBy !== "user" && item.startedBy !== "channel",
			startedAt: item.startedAt,
			...(item.endedAt ? { finishedAt: item.endedAt } : {}),
		})),
		...checks.map((check) => ({
			id: check.id,
			status: check.status,
			source: "event",
			error: check.status === "failed" ? "failed" : null,
			background: true,
			proactive: true,
			...(screens.get(check.id)?.length ? { screened: true, screenedSources: screens.get(check.id)! } : {}),
			startedAt: new Date(check.created_at).getTime(),
			...(check.finished_at ? { finishedAt: new Date(check.finished_at).getTime() } : {}),
		})),
	].sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
	const routines = ((await api("POST", "/api/routines/query", { botId })).body as { routines?: Routine[] }).routines ?? [];
	const schedules: Schedule[] = routines.flatMap((routine) =>
		routine.triggers.flatMap((trigger) =>
			trigger.kind === "schedule"
				? [
						{
							title: routine.name,
							prompt: routine.prompt,
							cron: trigger.cron ?? null,
							timeZone: trigger.timeZone,
							enabled: routine.active,
							kind: trigger.cron ? ("recurring" as const) : ("once" as const),
							runAt: routine.nextRunAt ?? trigger.at ?? null,
						},
					]
				: [],
		),
	);
	const scheduleRuns = botRuns
		.filter((item) => item.routineId)
		.map((item) => ({ title: routines.find((routine) => routine.id === item.routineId)?.name ?? item.title, observation: undefined, turnId: item.id }));
	const library = ((await api("POST", "/api/files/query", { botId })).body as { files?: FileRef[] }).files ?? [];
	const home: Record<string, Buffer> = {};
	for (const file of library) {
		const got = (await api("GET", `/api/files/${file.id}`)).body as { url?: string };
		if (!got.url) continue;
		const response = await fetch(new URL(got.url, stack.base), { headers: { cookie: client.cookie() } }).catch(() => undefined);
		if (response?.ok) home[file.name] = Buffer.from(await response.arrayBuffer());
	}
	const notes = ((await api("GET", `/api/bots/${botId}/notes`)).body as { notes?: { name: string; body: string }[] }).notes ?? [];
	const { tools, modelCalls, costUsd } = await transcriptOf(stack);
	// The files the bot wrote on its computer count as its work too, read as they are now.
	const written = [
		...new Set(
			tools.flatMap((call) =>
				(call.name === "write" || call.name === "edit") && !call.isError && typeof call.input?.path === "string" ? [call.input.path as string] : [],
			),
		),
	];
	const computerFiles: string[] = [];
	// A file made with a command (bash) is found in the bot's home folder, when the run used its computer.
	if (tools.some((call) => ["bash", "write", "edit"].includes(call.name)))
		for (const name of await stack.api.computerFiles(stack.accountId, botId).catch(() => [] as string[]))
			if (!written.includes(name)) written.push(name);
	for (const path of written) {
		if (home[path]) continue;
		const bytes = await stack.api.computerFile(stack.accountId, botId, path).catch(() => undefined);
		if (bytes) {
			home[path] = Buffer.from(bytes);
			computerFiles.push(path);
		}
	}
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
		replies: assistant.map((message) => message.text),
		turns,
		schedules,
		scheduleRuns,
		files: [...library.map((file) => file.name), ...computerFiles],
		home,
		trashed: [],
		artifacts: [],
		modelErrors: [],
		compactions: 0,
		writes: world.apps?.writes ?? [],
		calls: world.apps?.calls ?? [],
		memory: notes.map((note) => `${note.name}: ${note.body}`).join("\n"),
		usage: { tokens: 0, modelCalls, costUsd },
		seconds: (Date.now() - started) / 1000,
		world,
		...(world.apps ? { apps: world.apps } : {}),
		// A check asks as the scenario would: through the session, which answers the suite's own routes too.
		api: (method, path, body) => session.api(method, path, body),
		proactivity: session.proactivity,
		read: async (path) => home[path],
		text: async (path) => home[path]?.toString("utf8") ?? "",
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
				...approvals.map((approval) => `- ${approval.title}: ${approval.status}`),
			];
			return lines.join("\n");
		},
	};
	return run;
}

/** Every tool call of the bot's chat and its preparation, with its result, and the model calls and cost of its answers. */
async function transcriptOf(stack: Stack): Promise<{ tools: ToolCall[]; modelCalls: number; costUsd: number | null }> {
	// The observer's conversation, where automatic preparation reads its sources, beside the chat.
	const observer = (
		await stack.query("SELECT value FROM bot_meta WHERE bot_id = $1 AND key = 'observer_conversation'", [stack.botId])
	).rows[0]?.value as string | undefined;
	const read = async (bot: {
		harness: { root(ctx: typeof context): Promise<any>; conversation(id: never, ctx: typeof context): Promise<any> };
	}) => {
		const calls = new Map<string, ToolCall>();
		let modelCalls = 0;
		let cost = 0;
		let costKnown = false;
		const conversations = [await bot.harness.root(context)];
		if (observer) {
			const opened = await bot.harness.conversation((JSON.parse(observer) as { id: number }).id as never, context).catch(() => undefined);
			if (opened) conversations.push(opened);
		}
		for (const root of conversations) {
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
							calls.set(block.id, {
								id: block.id,
								name: block.name,
								input: block.arguments,
								output: "",
								isError: false,
								at: (message as { timestamp?: number } | undefined)?.timestamp ?? 0,
							});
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
		}
		return { tools: [...calls.values()], modelCalls, costUsd: costKnown ? cost : null };
	};
	const held = stack.api.runner.held(stack.botId);
	if (held) return read(held);
	const woke = await stack.api.runner.wake(stack.botId, stack.accountId, read);
	return woke.where === "here" && woke.result ? woke.result : { tools: [], modelCalls: 0, costUsd: null };
}
