// Waking a bot's run where the work is created (runtime rule 1): the work is committed first (`bot_inputs`), then this
// process tries to run the bot. If it holds the bot, it does the work now; if another process does, that one is told
// on the bot's work topic and takes the work from Postgres. A message during a run steers it (the harness's
// `whenBusy: "steer"`). Each input carries its own request id, so taking one twice never places it twice; a stop or a
// change of model is idempotent by nature.
import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import type { Grant } from "@knightcode/bots-protocol";
import { type AgentChange, InboxDoc, type InputEntry, type UserInput } from "@knightcode/durable";
import { type Fanout, inAccount, publish, topics } from "@knightcode/bots-db";
import { isPaused } from "@knightcode/bots-core/bots";
import { addHostEntry, type RoutineRunShown } from "@knightcode/bots-core/threads";
import type { Sql } from "@knightcode/bots-ports";
import type pg from "pg";
import type { BotRunner, RunningBot } from "./runner.ts";

const context = BACKGROUND_CONTEXT;

/** One piece of work for a bot, with the id that deduplicates it. */
export type BotInput =
	| {
			/** The user's words (or a card's answer). */
			kind?: "input";
			requestId: string;
			content: UserInput;
			/** `steer` (default): a message during a run steers it. `followUp`: it waits for the next run. */
			whenBusy?: "steer" | "followUp";
			/** A note after a card the owner answered: chats whose run stopped for the card hear this run's answer. */
			afterCard?: boolean;
			/** A routine's standing grant: what its run may do when outside text started it. */
			grant?: Grant;
			/** The owner's own message, as typed: notes relevant to it are recalled into the transcript ahead of it. */
			recall?: string;
			/** Placed as this entry, not as the owner's message (a routine's run); the model reads it as a user message still. */
			entry?: InputEntry;
	  }
	/** The owner's Stop: queued inputs are withdrawn and the run's live tasks end. */
	| { kind: "stop"; requestId: string }
	/** The owner changed the bot's model or thinking level: the next request uses it. */
	| { kind: "configure"; requestId: string; change: Pick<AgentChange, "model" | "thinkingLevel"> }
	/** The owner cleared the chat: the model's context starts again (the old entries stay as searchable history). */
	| { kind: "clear"; requestId: string }
	/** The owner's Try again after a failed run: the model is asked again where the run stopped. */
	| { kind: "retry"; requestId: string }
	/** A note for the model only, written into the chat's transcript without starting a run (a nudge it sent). */
	| { kind: "note"; requestId: string; entryKind: string; text: string }
	/** An automatic preparation check: run in the bot's separate observer conversation (`requestId` is the check's id). */
	| { kind: "observe"; requestId: string; prompt: string }
	/**
	 * A routine queued behind the run under way for too long: its queued input (`submission`) joins that run after its
	 * next step instead of waiting for it to end; the chat says so (`note`).
	 */
	| { kind: "handover"; requestId: string; submission: string; note: string }
	/** A routine due while the bot is busy, run beside its chat in a conversation of its own (bots/alongside.ts). */
	| {
			kind: "alongside";
			requestId: string;
			routineId: string;
			name: string;
			prompt: string;
			grant?: Grant;
			/** What its row in the chat shows: what started it, its instruction and the event. */
			shown?: RoutineRunShown;
	  };

/** Commits `input` for the bot, then wakes the bot here or tells the process running it. */
export async function wakeRun(
	pool: pg.Pool,
	runner: BotRunner,
	accountId: string,
	botId: string,
	input: BotInput,
): Promise<void> {
	await inAccount(pool, accountId, (db) => queueInput(db, accountId, botId, input));
	await wakeBot(pool, runner, accountId, botId);
}

/**
 * Records `input` for the bot inside the caller's transaction (in the account's scope), so it commits with whatever
 * else the caller writes; wake the bot after the commit (`wakeBot`).
 */
export async function queueInput(
	sql: Pick<Sql, "query">,
	accountId: string,
	botId: string,
	input: BotInput,
): Promise<void> {
	await sql.query(
		"INSERT INTO bot_inputs (id, account_id, bot_id, input) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING",
		[input.requestId, accountId, botId, JSON.stringify(input)],
	);
}

/** Wakes the bot here to take its committed inputs, or tells the process running it. */
export async function wakeBot(pool: pg.Pool, runner: BotRunner, accountId: string, botId: string): Promise<void> {
	await runner.wake(botId, accountId, (bot) => takeInputs(pool, bot, runner.inputHooks));
}

/**
 * What other topics do around each input the holder takes: `beforeSubmit` just before it is submitted (recall writes
 * the notes it needs ahead of it), `onAdmitted` once it is a submission (a chat's reply and a routine's grant follow it).
 */
export interface InputHooks {
	beforeSubmit?(bot: RunningBot, input: Extract<BotInput, { content: unknown }>): Promise<void>;
	onAdmitted?(bot: RunningBot, input: BotInput, submissionId: string): Promise<void>;
	/** An automatic preparation check to start in the observer conversation; it returns once the check is under way. */
	observe?(bot: RunningBot, input: Extract<BotInput, { kind: "observe" }>): Promise<void>;
	/** A routine to start beside the chat; it returns once the routine is under way. */
	alongside?(bot: RunningBot, input: Extract<BotInput, { kind: "alongside" }>): Promise<void>;
}

/**
 * Applies every input waiting for the bot, oldest first, and deletes each once it is admitted. Called by the holder
 * when it opens the bot and whenever it is told of new work.
 */
export async function takeInputs(pool: pg.Pool, bot: RunningBot, hooks?: InputHooks): Promise<number> {
	const { rows } = await inAccount(pool, bot.accountId, (db) =>
		db.query<{ id: string; input: string }>(
			"SELECT id, input FROM bot_inputs WHERE bot_id = $1 ORDER BY created_at, id",
			[bot.botId],
		),
	);
	const root = await bot.harness.root(context);
	// A paused bot starts nothing new: its work waits here, taken when the owner resumes it. Stop, a model change and a
	// cleared chat still apply. The entry points tell their senders it is paused; this holds whatever else arrives.
	const paused = await inAccount(pool, bot.accountId, (db) => isPaused(db as Sql, bot.accountId, bot.botId));
	let taken = 0;
	for (const row of rows) {
		const input = JSON.parse(row.input) as BotInput;
		if (paused && input.kind !== "stop" && input.kind !== "configure" && input.kind !== "clear") continue;
		taken++;
		if (input.kind === "stop") await root.abort(context);
		else if (input.kind === "configure") await root.configure(input.change, context);
		else if (input.kind === "clear") await root.reset(undefined, context);
		else if (input.kind === "retry") await root.submit({ type: "continue", requestId: input.requestId }, context);
		else if (input.kind === "note")
			await root.submit(
				{
					type: "write",
					requestId: input.requestId,
					entry: { kind: input.entryKind, model: [{ role: "user", content: input.text, timestamp: Date.now() }] },
				},
				context,
			);
		else if (input.kind === "observe") await hooks?.observe?.(bot, input);
		else if (input.kind === "alongside") await hooks?.alongside?.(bot, input);
		else if (input.kind === "handover") {
			// Still queued as a follow-up: it steers the running turn from its next step. Already started, nothing to do.
			const steered = await root.commit(async (tx) => {
				const item = (await tx.doc(InboxDoc, root.id)).items.find(
					(candidate) => String(candidate.id) === input.submission && candidate.mode === "followUp",
				);
				if (item) (item as { mode: string }).mode = "steer";
				return item !== undefined;
			}, context);
			if (steered) {
				await inAccount(pool, bot.accountId, (db) =>
					addHostEntry(db as Sql, bot.accountId, bot.botId, {
						kind: "event",
						id: `event-${input.requestId}`,
						text: input.note,
						createdAt: Date.now(),
					}),
				);
				await publish(pool, { topic: topics.botCards(bot.botId) });
			}
		} else {
			await hooks?.beforeSubmit?.(bot, input);
			// Admission is idempotent by request id: an input taken again after a crash finds its submission.
			const submission = await root.submit(
				{
					type: "input",
					content: input.content,
					requestId: input.requestId,
					whenBusy: input.whenBusy ?? "steer",
					...(input.entry ? { entry: input.entry } : {}),
				},
				context,
			);
			await hooks?.onAdmitted?.(bot, input, String(submission.id));
		}
		await inAccount(pool, bot.accountId, (db) => db.query("DELETE FROM bot_inputs WHERE id = $1", [row.id]));
	}
	return taken;
}

/**
 * The runner hooks that take a bot's inputs: on open (what arrived while it was closed) and on every signal of new
 * work while it is open here. Pass them to `createBotRunner` (`onOpen`, `onClose`). A signal also resumes the bot's
 * due work: the alarm that ends a sleep (a model retry's backoff) fires in whichever process runs the job, and when
 * another process holds the bot it can only signal; the harness arms no timer of its own while the alarm stands in.
 */
export function inputHooks(pool: pg.Pool, fanout: Pick<Fanout, "subscribe">, hooks?: InputHooks) {
	const listening = new Map<string, () => void>();
	return {
		async onOpen(bot: RunningBot): Promise<void> {
			// One take at a time per bot: a signal during a take queues behind it.
			let taking = Promise.resolve();
			const take = () => {
				taking = taking
					.then(() => takeInputs(pool, bot, hooks))
					.then(() => bot.harness.resume())
					.catch((error: unknown) => console.error(`bot ${bot.botId}: taking new work failed`, error));
				return taking;
			};
			listening.get(bot.botId)?.();
			listening.set(
				bot.botId,
				fanout.subscribe(topics.botWork(bot.botId), () => void take()),
			);
			await take();
		},
		onClose(bot: RunningBot): void {
			listening.get(bot.botId)?.();
			listening.delete(bot.botId);
		},
	};
}
