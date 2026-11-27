// Runs bots on this process: a bot's agent harness opens only under the bot's lease, so one process runs a bot at a
// time, and closes once the bot has nothing to do. Work starts where it is created (`wake`); a bot another process
// holds is told on its `bot-work` topic. The harness persists after every step, so a process that dies leaves the run
// to whichever process takes the lapsed lease next, and the run resumes from its last committed step.
import type { Context } from "@knightcode/chord";
import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import { Harness, type HarnessOptions, type Wake } from "@knightcode/durable";
import {
	type Fanout,
	type HeldLease,
	LeaseHeldError,
	LeaseLostError,
	openHarnessStorage,
	publish,
	topics,
	withLease,
} from "@knightcode/bots-db";
import type pg from "pg";
import type { InputHooks } from "./wake.ts";

const context: Context = BACKGROUND_CONTEXT;

/** What a bot's harness is opened with, per bot: everything `Harness.open` takes but its storage and wake. */
export type BotHarnessOptions = Omit<HarnessOptions, "onWake">;

/** The open harness of a bot this process runs, for the work it was woken for. */
export interface RunningBot {
	readonly botId: string;
	readonly accountId: string;
	readonly harness: Harness;
	readonly lease: HeldLease;
}

/** The clock and timers `sleepUntil` runs on (tests give their own). */
export interface SleepClock {
	now(): number;
	set(fire: () => void, ms: number): unknown;
	clear(timer: unknown): void;
}

const REAL_CLOCK: SleepClock = {
	now: () => Date.now(),
	set: (fire, ms) => setTimeout(fire, ms),
	clear: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

/**
 * Calls `due` once `at` has passed, and returns what cancels it. A timer can fire a few milliseconds early: one that
 * does is armed again for the rest, since resuming before the sleep's end does nothing and nothing else would wake the
 * run (its wake has not changed). Found live: a model retry's backoff never ended, and the bot showed "Thinking" for good.
 */
export function sleepUntil(at: number, due: () => void, clock: SleepClock = REAL_CLOCK): () => void {
	let timer: unknown;
	const arm = () => {
		timer = clock.set(() => (clock.now() < at ? arm() : due()), Math.max(0, at - clock.now()));
	};
	arm();
	return () => clock.clear(timer);
}

export interface BotRunnerOptions {
	pool: pg.Pool;
	fanout: Fanout;
	/** The options a bot's harness opens with (models, registry, settings, env). Called each time one opens. */
	harnessOptions(botId: string, accountId: string): BotHarnessOptions | Promise<BotHarnessOptions>;
	/** Called once a bot's harness is open and before it resumes: installs tools, attaches the live view. */
	onOpen?(bot: RunningBot): void | Promise<void>;
	/** Called when a bot's harness has closed here, before its lease is released. */
	onClose?(bot: RunningBot): void | Promise<void>;
	/** Called with every wake value of a running bot: the alarm job is armed from it. */
	onWake?(bot: RunningBot, wake: Wake): void | Promise<void>;
	/** How long a lease outlives its last renewal; 30 s by default. A process that dies holds a bot this long. */
	leaseTtlMs?: number;
	/** How long an idle bot stays open before it closes; 10 s by default. */
	idleMs?: number;
	/** Around each input, wherever it is taken (`takeInputs`). */
	inputHooks?: InputHooks;
}

/** The bots this process runs. */
export interface BotRunner {
	/**
	 * Makes sure `botId`'s harness runs somewhere and gives it `work` if this process holds it. Returns `here` with the
	 * work's result when this process runs the bot, or `elsewhere` when another process does (it was told).
	 */
	wake<T>(
		botId: string,
		accountId: string,
		work?: (bot: RunningBot) => Promise<T>,
	): Promise<{ where: "here"; result: T | undefined } | { where: "elsewhere" }>;
	/** The bots open here now. */
	running(): readonly string[];
	/** The bot if it is open here now (its harness is ready), else undefined. */
	held(botId: string): RunningBot | undefined;
	/** The options' hooks around each input. */
	readonly inputHooks?: InputHooks;
	/** Stops taking bots, lets each open harness finish its current step, closes them and releases their leases. */
	drain(): Promise<void>;
}

interface OpenBot extends RunningBot {
	/** Resolves when the bot is closed and its lease released. */
	readonly done: Promise<void>;
	/** Starts or restarts the idle countdown once the harness reports nothing to do. */
	touch(): void;
	/** Work through `wake` begins: false when the bot is already closing. The idle close waits while any runs. */
	begin(): boolean;
	/** That work ended: the idle countdown starts again. */
	end(): void;
	close(): void;
}

/** Creates the runner. Bots open only through `wake` (or the recovery scan and alarm job, which call it). */
export function createBotRunner(options: BotRunnerOptions): BotRunner {
	const open = new Map<string, Promise<OpenBot>>();
	/** The open bots whose harness is ready, for `held`. */
	const readyBots = new Map<string, OpenBot>();
	const leaseTtlMs = options.leaseTtlMs ?? 30_000;
	const idleMs = options.idleMs ?? 10_000;
	let draining = false;

	const start = (botId: string, accountId: string): Promise<OpenBot> => {
		let ready!: (bot: OpenBot) => void;
		let failed!: (error: unknown) => void;
		const opened = new Promise<OpenBot>((resolve, reject) => {
			ready = resolve;
			failed = reject;
		});
		const done = withLease(options.pool, topics.bot(botId), { ttlMs: leaseTtlMs }, async (lease) => {
			const storage = await openHarnessStorage({ pool: options.pool, accountId, botId, lease });
			let bot: OpenBot | undefined;
			let idle: ReturnType<typeof setTimeout> | undefined;
			// The harness arms no timer of its own while `onWake` is given: a bot open here resumes its due sleeps from this
			// one, and the alarm job covers the time it is closed.
			let sleep: (() => void) | undefined;
			// Work through `wake` in flight, and whether the bot is closing: closing waits for the one, refuses the other.
			let working = 0;
			let closed = false;
			let finish!: () => void;
			const closing = new Promise<void>((resolve) => (finish = () => ((closed = true), resolve())));
			const harness = await Harness.open(
				storage,
				{
					...(await options.harnessOptions(botId, accountId)),
					onWake: (wake) => {
						if (bot === undefined) return;
						void Promise.resolve(options.onWake?.(bot, wake)).catch((error: unknown) =>
							console.error(`bot ${botId}: arming its alarm failed`, error),
						);
						sleep?.();
						sleep = undefined;
						if (wake.at !== undefined) {
							const open = harness;
							sleep = sleepUntil(wake.at, () => open.resume());
						}
						if (wake.active) {
							if (idle) clearTimeout(idle);
							idle = undefined;
						} else bot.touch();
					},
				},
				context,
			);
			const touch = () => {
				if (idle) clearTimeout(idle);
				idle = setTimeout(() => {
					// A bot that only sleeps closes too: the alarm job, armed from the same wake, opens it again when due.
					if (!harness.wake().active && working === 0) finish();
				}, idleMs);
			};
			bot = {
				botId,
				accountId,
				harness,
				lease,
				done: Promise.resolve(),
				touch,
				begin() {
					if (closed) return false;
					working++;
					return true;
				},
				end() {
					working--;
					touch();
				},
				close: () => finish(),
			};
			lease.signal.addEventListener("abort", () => finish(), { once: true });
			try {
				await options.onOpen?.(bot);
				// Armed before resume() runs anything, as before any call that can start work.
				await options.onWake?.(bot, harness.wake());
				harness.resume();
				ready(bot);
				bot.touch();
				await closing;
			} finally {
				if (idle) clearTimeout(idle);
				sleep?.();
				// Waits for the step in flight: the harness persists it before it closes.
				await harness.close(context).catch((error: unknown) => console.error(`bot ${botId}: close failed`, error));
				await Promise.resolve(options.onClose?.(bot)).catch((error: unknown) =>
					console.error(`bot ${botId}: onClose failed`, error),
				);
			}
		}).catch((error: unknown) => {
			failed(error);
			if (!(error instanceof LeaseHeldError) && !(error instanceof LeaseLostError))
				console.error(`bot ${botId} stopped`, error);
		});
		const entry = opened.then((bot) => ({ ...bot, done }));
		open.set(botId, entry);
		void entry.then((bot) => readyBots.set(botId, bot)).catch(() => undefined);
		void done.finally(() => {
			if (open.get(botId) === entry) open.delete(botId);
			readyBots.delete(botId);
		});
		// A failed open must not leave an entry behind for the next wake.
		entry.catch(() => {
			if (open.get(botId) === entry) open.delete(botId);
		});
		return entry;
	};

	return {
		async wake(botId, accountId, work) {
			if (draining) {
				await publish(options.pool, { topic: topics.botWork(botId) });
				return { where: "elsewhere" };
			}
			let bot: OpenBot;
			for (;;) {
				try {
					bot = await (open.get(botId) ?? start(botId, accountId));
				} catch (error) {
					if (!(error instanceof LeaseHeldError)) throw error;
					// Another process runs the bot: it picks the work up from Postgres when told.
					await publish(options.pool, { topic: topics.botWork(botId) });
					return { where: "elsewhere" };
				}
				if (bot.begin()) break;
				// It was closing (idle) as the work arrived: once closed, it opens again for the work.
				await bot.done;
			}
			try {
				return { where: "here", result: work ? await work(bot) : undefined };
			} finally {
				bot.end();
			}
		},
		running: () => [...open.keys()],
		held: (botId) => (open.has(botId) ? readyBots.get(botId) : undefined),
		...(options.inputHooks ? { inputHooks: options.inputHooks } : {}),
		async drain() {
			draining = true;
			const bots = await Promise.allSettled([...open.values()]);
			for (const bot of bots) if (bot.status === "fulfilled") bot.value.close();
			await Promise.allSettled(bots.map((bot) => (bot.status === "fulfilled" ? bot.value.done : undefined)));
		},
	};
}
