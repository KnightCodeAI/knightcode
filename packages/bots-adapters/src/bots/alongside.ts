// Routines that run alongside a busy chat. A routine whose time comes while the bot is in the middle of other work
// (and whose owner did not ask it to wait) runs on time in a conversation of its own, with the chat's tools, the
// chat's latest messages for context and its routine's grant; when it ends its answer is posted in the chat as the
// bot's message and noted in the chat's transcript. One such lane runs at a time; a second routine due meanwhile waits
// behind the chat as before (and is handed to it after five minutes).
//
// Safety: what allows an action is never widened by the second lane. The outside-text mark is shared by both lanes
// and is not cleared while either runs (`laneBusy`), so outside text read in one makes the other ask too; and the
// routine grant a run acts within is the bot's (`runGrant`): while the owner's own message is in progress beside a
// routine, neither lane gets a grant, so an outside-marked action asks.
import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import { meta, setMeta } from "@knightcode/bots-core/bots";
import { RoutineStore, takeRunVerdict } from "@knightcode/bots-core/routines";
import { addHostEntry, hostEntry, isQuiet, statusOf, viewOfFrames } from "@knightcode/bots-core/threads";
import { framesSince } from "@knightcode/bots-db";
import type { Database, Sql } from "@knightcode/bots-ports";
import type { Grant, RoutineRunEntry } from "@knightcode/bots-protocol";
import type { Extension, SubmissionId } from "@knightcode/durable";
import type pg from "pg";
import type { BotRunner, RunningBot } from "../runs/runner.ts";
import { type BotInput, queueInput, wakeBot } from "../runs/wake.ts";
import { cardsChanged } from "./actions.ts";

const context = BACKGROUND_CONTEXT;

/** The routine running beside the chat, if one is. */
export const ALONGSIDE = "alongside_routine";

/** How many of the chat's latest messages the routine reads for context. */
const RECENT = 8;

export type AlongsideInput = Extract<BotInput, { kind: "alongside" }>;

/** The routine beside the chat; `conversationId` is its own conversation once it has started (my_routines finds it). */
type Running = { requestId: string; routineId: string; name: string; submissionId?: number; conversationId?: string };

export interface AlongsideConfig {
	pool: pg.Pool;
	database: Database;
	runner(): BotRunner;
}

/** Whether either lane of the bot is working: its chat's run, or a routine beside it. Marks are kept while it is. */
export async function laneBusy(sql: Sql, botId: string): Promise<boolean> {
	return (await meta(sql, botId, "status")) === "working" || Boolean(await meta(sql, botId, ALONGSIDE));
}

/** Whether a routine already runs beside the chat. */
export async function alongsideRunning(sql: Sql, botId: string): Promise<boolean> {
	return Boolean(await meta(sql, botId, ALONGSIDE));
}

/**
 * Queues a routine's run beside the chat inside the caller's transaction (wake the bot after the commit). The lane is
 * taken now, so a second routine due meanwhile queues behind the chat instead.
 */
export async function queueAlongside(
	sql: Sql,
	accountId: string,
	botId: string,
	input: Omit<AlongsideInput, "kind">,
): Promise<void> {
	await setMeta(
		sql,
		accountId,
		botId,
		ALONGSIDE,
		JSON.stringify({ requestId: input.requestId, routineId: input.routineId, name: input.name } satisfies Running),
	);
	await queueInput(sql, accountId, botId, { kind: "alongside", ...input });
}

/** Starts the routine's run beside the chat, in a conversation of its own; returns once it is under way. */
export async function startAlongside(
	config: AlongsideConfig,
	bot: RunningBot,
	input: AlongsideInput,
	extensions: readonly Extension[],
): Promise<void> {
	const { accountId, botId, harness } = bot;
	const recent = viewOfFrames(await framesSince(config.pool, accountId, botId, undefined))
		.entries.flatMap((entry) =>
			entry.kind === "message" ? [`${entry.role === "user" ? "Owner" : "You"}: ${entry.text.slice(0, 600)}`] : [],
		)
		.slice(-RECENT);
	const content = [
		input.prompt,
		"You are running beside your chat with the owner, which is busy with other work, so this runs on time instead of waiting. When you finish, your final answer is posted in that chat as your message: write it for the owner.",
		...(recent.length ? [`The chat's latest messages, for context:\n${recent.join("\n")}`] : []),
	].join("\n\n");
	const model = await config.database.account(accountId, async (sql) => {
		const { botModel } = await import("@knightcode/bots-core/bots");
		return botModel(sql, botId);
	});
	const conversation = await harness.createConversation(
		{ ownership: { kind: "ownerless" }, agent: { ...(model ? { model } : {}), extensions: [...extensions] } },
		context,
	);
	const submission = await conversation.submit(
		{ type: "input", content, requestId: input.requestId, whenBusy: "followUp" },
		context,
	);
	await config.database.account(accountId, async (sql) => {
		// Its grant, for the gate (`runGrant` reads the bot's runs in progress).
		await sql.query(
			"INSERT INTO run_inputs (request_id, account_id, bot_id, submission_id, grant_json, at) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (request_id) DO UPDATE SET submission_id = excluded.submission_id",
			[
				input.requestId,
				accountId,
				botId,
				String(submission.id),
				input.grant ? JSON.stringify(input.grant) : null,
				Date.now(),
			],
		);
		await setMeta(
			sql,
			accountId,
			botId,
			ALONGSIDE,
			JSON.stringify({
				requestId: input.requestId,
				routineId: input.routineId,
				name: input.name,
				submissionId: Number(submission.id),
				conversationId: String(conversation.id),
			} satisfies Running),
		);
		// Its row in the chat, running; it ends with the run's answer (`settle`).
		await addHostEntry(sql, accountId, botId, {
			kind: "routine-run",
			id: runRowId(input.requestId),
			createdAt: Date.now(),
			routineId: input.routineId,
			name: input.name,
			source: input.shown?.source ?? "schedule",
			title: input.shown?.title ?? "Ran on its schedule",
			prompt: input.shown?.prompt ?? "",
			...(input.shown?.appId ? { appId: input.shown.appId } : {}),
			...(input.shown?.event ? { event: input.shown.event } : {}),
			status: "running",
			messages: [],
		} satisfies RoutineRunEntry);
	});
	await cardsChanged(config.pool, botId);
	void settle(config, bot, {
		requestId: input.requestId,
		routineId: input.routineId,
		name: input.name,
		submissionId: Number(submission.id),
	}).catch((error: unknown) => console.error(`bot ${botId}: routine beside the chat`, error));
}

/** How often a routine running beside the chat is looked at for the status that names its row. */
const STATUS_POLL_MS = 2_000;

/** The first status a run's own conversation set ("Reviewing PR #13"): it names the run's row. */
async function firstStatus(harness: RunningBot["harness"], conversationId: unknown): Promise<string | undefined> {
	const conversation = await harness.conversation(conversationId as never, context).catch(() => undefined);
	const entries = conversation ? (await conversation.entries({}, 200, undefined, context)).items : [];
	for (const entry of entries) {
		const content = (entry.model?.[0] as { content?: unknown } | undefined)?.content;
		const call = Array.isArray(content)
			? (content as { type?: string; name?: string; arguments?: { status?: unknown } }[]).find(
					(block) => block.type === "toolCall" && block.name === "set_status",
				)
			: undefined;
		const label = call ? statusOf(call.arguments?.status) : undefined;
		if (label) return label;
	}
	return undefined;
}

/** The id of a run's row beside the chat: started running, then ended with the answer. */
const runRowId = (requestId: string) => `alongside-${requestId}`;

/** When the bot opens: a routine beside the chat whose run outlived the process that started it is waited on here. */
export async function resumeAlongside(config: AlongsideConfig, bot: RunningBot): Promise<void> {
	const saved = await config.database.account(bot.accountId, (sql) => meta(sql, bot.botId, ALONGSIDE));
	if (!saved) return;
	const running = JSON.parse(saved) as Running;
	// Queued but not started: its input is still waiting and starts it.
	if (running.submissionId === undefined) return;
	void settle(config, bot, running).catch((error: unknown) =>
		console.error(`bot ${bot.botId}: routine beside the chat`, error),
	);
}

/** Waits for the routine's run to end, posts its answer in the chat and records how it went; the lane is free again. */
async function settle(config: AlongsideConfig, bot: RunningBot, running: Running): Promise<void> {
	const { accountId, botId, harness } = bot;
	const submission = await harness.submission(running.submissionId as SubmissionId, context);
	// While it runs, its row takes the run's first status as soon as the bot sets it, as a run in the chat does.
	let label: string | undefined;
	const conversationId = submission ? (await submission.status(context)).conversationId : undefined;
	const watch = setInterval(() => {
		if (label || conversationId === undefined) return;
		void firstStatus(harness, conversationId)
			.then(async (found) => {
				if (!found || label) return;
				label = found;
				await config.database.account(accountId, async (sql) => {
					const row = await hostEntry(sql, botId, runRowId(running.requestId));
					if (row?.kind === "routine-run" && row.status === "running")
						await addHostEntry(sql, accountId, botId, { ...row, label: found });
				});
				await cardsChanged(config.pool, botId);
			})
			.catch((error: unknown) => console.error(`bot ${botId}: routine beside the chat, status`, error));
	}, STATUS_POLL_MS);
	const settled = submission ? await submission.wait(context).finally(() => clearInterval(watch)) : undefined;
	clearInterval(watch);
	let text = "";
	if (settled?.type === "input") label ??= await firstStatus(harness, settled.conversationId);
	if (settled?.status === "done" && settled.type === "input") {
		const conversation = await harness.conversation(settled.conversationId as never, context).catch(() => undefined);
		const answer = conversation
			? (await conversation.entries({ minEntryId: settled.answer, maxEntryId: settled.answer }, 1, undefined, context))
					.items[0]
			: undefined;
		const message = answer?.model?.[0] as { content?: { type: string; text?: string }[] } | undefined;
		text = (message?.content ?? [])
			.filter((block) => block.type === "text")
			.map((block) => block.text)
			.join("")
			.trim();
	}
	const ok = settled?.status === "done";
	await config.database.account(accountId, async (sql) => {
		const store = new RoutineStore(sql, accountId, botId);
		const verdict = await takeRunVerdict(sql, botId, running.requestId);
		// Nothing new (said with my_routines, or a PASS answer): nothing goes into the chat but the line that it ended.
		if (ok && ((verdict && "quiet" in verdict) || isQuiet(text))) text = "";
		if (ok) {
			await store.markEnded(running.routineId, false);
			await sql.query("DELETE FROM routine_retries WHERE routine_id = $1", [running.routineId]);
			// It said its task could not be done: the run shows so, and its report still goes in the chat.
			if (verdict && "failed" in verdict) await store.markFailed(running.routineId, verdict.failed);
		} else await store.markFailed(running.routineId);
		await sql.query("DELETE FROM run_inputs WHERE request_id = $1", [running.requestId]);
		await setMeta(sql, accountId, botId, ALONGSIDE, "");
		// Its row ends with the answer, or as nothing new, or failed. A row from before rows were kept starts here.
		const row = await hostEntry(sql, botId, runRowId(running.requestId));
		const now = Date.now();
		const started: RoutineRunEntry =
			row?.kind === "routine-run"
				? row
				: {
						kind: "routine-run",
						id: runRowId(running.requestId),
						createdAt: now,
						routineId: running.routineId,
						name: running.name,
						source: "schedule",
						title: "Ran on its schedule",
						prompt: "",
						status: "running",
						messages: [],
					};
		const failed = !ok || (verdict !== undefined && "failed" in verdict);
		await addHostEntry(sql, accountId, botId, {
			...started,
			...(label ? { label } : {}),
			status: failed ? "failed" : text ? "done" : "quiet",
			messages: text ? [{ id: `${started.id}-answer`, text, createdAt: now }] : [],
		});
		// The chat's own transcript learns what the routine said, without starting a run.
		if (text)
			await queueInput(sql, accountId, botId, {
				kind: "note",
				requestId: `alongside-note:${running.requestId}`,
				entryKind: "routine-result",
				text: `[Routine "${running.name}" ran beside this chat and posted:]\n${text.slice(0, 8_000)}`,
			});
	});
	await cardsChanged(config.pool, botId);
	if (text) await wakeBot(config.pool, config.runner(), accountId, botId);
}
