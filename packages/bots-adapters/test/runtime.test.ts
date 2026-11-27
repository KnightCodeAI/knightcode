// The runtime end to end against a real Postgres (skipped without BOTS_TEST_DATABASE_URL). Two "processes" are two
// bot runners, each with its own pool and fanout, over one database and one faux model, as two copies of the same
// image would be. They prove the phase 2 rules: one runner per bot, a process that dies mid-step leaves the run to
// another that resumes it, and an outward action interrupted mid-send is not sent again.
import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import {
	type AssistantMessage,
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxToolCall,
	type ToolResultMessage,
} from "@knightcode/ai";
import {
	createRegistry,
	defineExtension,
	defineTool,
	type EntryRecord,
	ToolResultEntry,
	type Wake,
} from "@knightcode/durable";
import { obj } from "@knightcode/schema";
import { openFanout, type Fanout } from "@knightcode/bots-db";
import { createTestDatabase, type TestDatabase, testServerUrl } from "@knightcode/bots-db/testing";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
	botsToRecover,
	createBotRunner,
	inputHooks,
	nextAlarm,
	type BotRunner,
	type RunningBot,
	wakeRun,
} from "../src/runs/index.ts";
import { migrateJobQueue, openJobAdder } from "../src/providers/jobs/graphile/index.ts";
import { armBotAlarm } from "../src/runs/alarm.ts";

const context = BACKGROUND_CONTEXT;
const ACCOUNT = "acct-runtime";

/** One faux model and one registry, as every copy of the image has the same code. */
function botWorld() {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = createRegistry();
	return { faux, models, registry };
}

type World = ReturnType<typeof botWorld>;

interface Process {
	pool: pg.Pool;
	fanout: Fanout;
	runner: BotRunner;
	wakes: Wake[];
	kill(): Promise<void>;
}

describe.skipIf(!testServerUrl)("bot runtime", () => {
	let database: TestDatabase;
	const processes: Process[] = [];

	beforeAll(async () => {
		database = await createTestDatabase();
		await migrateJobQueue(database.ownerUrl, "bots_app");
	}, 120_000);

	afterEach(async () => {
		for (const process of processes.splice(0)) await process.kill().catch(() => undefined);
	});

	afterAll(async () => {
		await database?.drop();
	});

	async function startProcess(
		world: World,
		options: { leaseTtlMs?: number; idleMs?: number; withInputs?: boolean } = {},
	): Promise<Process> {
		const pool = new pg.Pool({ connectionString: database.runtimeUrl, max: 6 });
		const fanout = await openFanout({ connectionString: database.runtimeUrl });
		const wakes: Wake[] = [];
		const inputs = options.withInputs ? inputHooks(pool, fanout) : undefined;
		const runner = createBotRunner({
			pool,
			fanout,
			harnessOptions: () => ({ models: world.models, registry: world.registry }),
			onOpen: async (bot: RunningBot) => {
				await bot.harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
				await inputs?.onOpen(bot);
			},
			onClose: (bot) => inputs?.onClose(bot),
			onWake: (_bot, wake) => void wakes.push(wake),
			leaseTtlMs: options.leaseTtlMs ?? 2_000,
			idleMs: options.idleMs ?? 200,
		});
		const process: Process = {
			pool,
			fanout,
			runner,
			wakes,
			// A crash: nothing is drained or released; the lease lapses and the connections die.
			async kill() {
				await fanout.close().catch(() => undefined);
				await pool.end().catch(() => undefined);
			},
		};
		processes.push(process);
		return process;
	}

	const entriesOf = async (bot: RunningBot): Promise<EntryRecord[]> => {
		const root = await bot.harness.root(context);
		return [...(await root.entries({}, 1000, undefined, context)).items].reverse();
	};

	it("runs a bot in one process at a time: a second process is told, not given the bot", async () => {
		const world = botWorld();
		world.faux.setResponses([fauxAssistantMessage([fauxText("hello from the one runner")])]);
		const first = await startProcess(world, { idleMs: 60_000 });
		const second = await startProcess(world, { idleMs: 60_000 });
		const told: string[] = [];
		second.fanout.subscribe("bot-work:solo", () => told.push("second"));
		first.fanout.subscribe("bot-work:solo", () => told.push("first"));

		const here = await first.runner.wake("solo", ACCOUNT, async (bot) => {
			const root = await bot.harness.root(context);
			const submission = await root.submit({ type: "input", content: "hi", requestId: "m1" }, context);
			await submission.wait(context);
			return (await entriesOf(bot)).length;
		});
		expect(here.where).toBe("here");
		const elsewhere = await second.runner.wake("solo", ACCOUNT);
		expect(elsewhere).toEqual({ where: "elsewhere" });
		await expect.poll(() => told.length).toBeGreaterThan(0);
		expect(first.runner.running()).toEqual(["solo"]);
		expect(second.runner.running()).toEqual([]);
	});

	it("delivers a message sent through another process to the bot's run, which takes it in", async () => {
		const world = botWorld();
		const asks: string[] = [];
		let release!: () => void;
		const holding = new Promise<void>((resolve) => (release = resolve));
		// The first answer waits until the steering message is in; the model then sees both words in one run.
		world.faux.setResponses([
			async (transcript) => {
				asks.push(JSON.stringify(transcript.messages.map((message) => message.role)));
				await holding;
				return fauxAssistantMessage([fauxText("thinking")]);
			},
			async (transcript) => {
				asks.push(JSON.stringify(transcript.messages.map((message) => message.role)));
				return fauxAssistantMessage([fauxText("both seen")]);
			},
		]);
		const running = await startProcess(world, { idleMs: 60_000, withInputs: true });
		const front = await startProcess(world, { idleMs: 60_000, withInputs: true });
		await wakeRun(running.pool, running.runner, ACCOUNT, "steered", { requestId: "m1", content: "first" });
		await expect.poll(() => asks.length).toBe(1);
		// The front process does not run the bot: it commits the input and tells the runner.
		await wakeRun(front.pool, front.runner, ACCOUNT, "steered", { requestId: "m2", content: "and second" });
		expect(front.runner.running()).toEqual([]);
		await expect
			.poll(async () => (await front.pool.query("SELECT 1 FROM bot_inputs WHERE id = 'm2'")).rowCount, {
				timeout: 10_000,
			})
			.toBe(0);
		release();
		// The steer queued behind the answer the model was writing, so it is placed at the run's final boundary and starts
		// the next generation (durable spec section 6): the model is asked again with both messages.
		await expect.poll(() => asks.length, { timeout: 10_000 }).toBe(2);
		const outcome = await running.runner.wake("steered", ACCOUNT, async (bot) => {
			await bot.harness.waitForIdle(context);
			return (await entriesOf(bot)).map((entry) => entry.kind);
		});
		const kinds = outcome.where === "here" ? outcome.result! : [];
		expect(kinds).toEqual(["knightcode.user", "knightcode.assistant", "knightcode.user", "knightcode.assistant"]);
		expect(JSON.parse(asks[1]!)).toEqual(["user", "assistant", "user"]);
		// A retake of the same input (a crash between admission and delete) places nothing again.
		await wakeRun(running.pool, running.runner, ACCOUNT, "steered", { requestId: "m2", content: "and second" });
		const again = await running.runner.wake("steered", ACCOUNT, async (bot) => {
			await bot.harness.waitForIdle(context);
			return (await entriesOf(bot)).filter((entry) => entry.kind === "knightcode.user").length;
		});
		expect(again.where === "here" ? again.result : undefined).toBe(2);
	}, 30_000);

	it("resumes a model retry's backoff in the process holding the bot when the alarm fires in another", async () => {
		const world = botWorld();
		let retried = false;
		world.faux.setResponses([
			fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 The model is overloaded" }),
			async () => {
				retried = true;
				return fauxAssistantMessage([fauxText("answered after the retry")]);
			},
		]);
		const holder = await startProcess(world, { idleMs: 60_000, withInputs: true });
		const alarm = await startProcess(world, { idleMs: 60_000, withInputs: true });
		await wakeRun(holder.pool, holder.runner, ACCOUNT, "retrying", { requestId: "r1", content: "hello" });
		// The first answer failed: the run sleeps until its backoff ends, with no timer of its own (the alarm stands in).
		await expect.poll(() => holder.wakes.at(-1)?.at, { timeout: 10_000 }).toBeGreaterThan(0);
		const until = holder.wakes.at(-1)!.at!;
		await expect.poll(() => Date.now() >= until, { timeout: 10_000 }).toBe(true);
		// The alarm job runs in the other process, which cannot open the bot: it signals the holder, which resumes it.
		expect(await alarm.runner.wake("retrying", ACCOUNT, async (bot) => bot.harness.resume())).toEqual({
			where: "elsewhere",
		});
		// Watched without touching the holder: opening the bot there would resume it on its own.
		await expect.poll(() => retried, { timeout: 10_000 }).toBe(true);
	}, 30_000);

	it("resumes a model retry's backoff in another process after the holder closed the sleeping bot", async () => {
		const world = botWorld();
		let retried = false;
		world.faux.setResponses([
			fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 The model is overloaded" }),
			async () => {
				retried = true;
				return fauxAssistantMessage([fauxText("answered after the retry")]);
			},
		]);
		const holder = await startProcess(world, { idleMs: 200, withInputs: true });
		const alarm = await startProcess(world, { idleMs: 60_000, withInputs: true });
		await wakeRun(holder.pool, holder.runner, ACCOUNT, "closing", { requestId: "c1", content: "hello" });
		await expect.poll(() => holder.wakes.at(-1)?.at, { timeout: 10_000 }).toBeGreaterThan(0);
		// A bot that only sleeps closes: the holder lets it go during the backoff.
		await expect.poll(() => holder.runner.running(), { timeout: 10_000 }).toEqual([]);
		const until = holder.wakes.at(-1)!.at!;
		await expect.poll(() => Date.now() >= until, { timeout: 10_000 }).toBe(true);
		const fired = await alarm.runner.wake("closing", ACCOUNT, async (bot) => bot.harness.resume());
		expect(fired.where).toBe("here");
		await expect.poll(() => retried, { timeout: 10_000 }).toBe(true);
	}, 30_000);

	it("resumes the run in another process when the one running it dies mid-step", async () => {
		const world = botWorld();
		// The first answer never comes: the process dies while the model is answering.
		let reached!: () => void;
		const asked = new Promise<void>((resolve) => (reached = resolve));
		world.faux.setResponses([
			(_context, options) =>
				new Promise<AssistantMessage>((_resolve, reject) => {
					reached();
					options?.signal?.addEventListener("abort", () => reject(options.signal!.reason), { once: true });
				}),
			fauxAssistantMessage([fauxText("answered after the restart")]),
		]);
		const doomed = await startProcess(world, { leaseTtlMs: 1_000, idleMs: 60_000 });
		await doomed.runner.wake("phoenix", ACCOUNT, async (bot) => {
			const root = await bot.harness.root(context);
			await root.submit({ type: "input", content: "please answer", requestId: "m1" }, context);
		});
		await asked;
		await doomed.kill();

		// The next process finds the bot with live work and an expired lease, and takes it.
		const survivor = await startProcess(world, { leaseTtlMs: 1_000, idleMs: 60_000 });
		await expect
			.poll(async () => (await botsToRecover(survivor.pool)).map((bot) => bot.botId), { timeout: 10_000 })
			.toContain("phoenix");
		const outcome = await survivor.runner.wake("phoenix", ACCOUNT, async (bot) => {
			await bot.harness.waitForIdle(context);
			return (await entriesOf(bot)).map((entry) => entry.model?.[0]).filter(Boolean);
		});
		expect(outcome.where).toBe("here");
		const texts = (outcome.where === "here" ? outcome.result! : []).map((message) =>
			message!.role === "assistant"
				? message!.content.map((part) => (part.type === "text" ? part.text : "")).join("")
				: message!.role,
		);
		expect(texts).toContain("answered after the restart");
	}, 30_000);

	it("never sends an outward action again when its outcome is unknown after a crash", async () => {
		const world = botWorld();
		const sends: string[] = [];
		let sending!: () => void;
		const midSend = new Promise<void>((resolve) => (sending = resolve));
		// The send reaches the outside world, then the process dies before its result is stored.
		const sendEmail = defineTool({
			name: "send_email",
			description: "Send an email",
			parameters: obj({}),
			replay: "unsafe",
			execute: async () => {
				sends.push("sent");
				sending();
				return new Promise<never>(() => undefined);
			},
		});
		world.registry.install(defineExtension({ name: "mail", tools: [sendEmail] }));
		world.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("send_email", {}, { id: "c1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("I could not tell whether the email went out")]),
		]);
		const doomed = await startProcess(world, { leaseTtlMs: 1_000, idleMs: 60_000 });
		await doomed.runner.wake("mailer", ACCOUNT, async (bot) => {
			const root = await bot.harness.root(context);
			await root.submit({ type: "input", content: "email the report", requestId: "m1" }, context);
		});
		await midSend;
		await doomed.kill();

		const survivor = await startProcess(world, { leaseTtlMs: 1_000, idleMs: 60_000 });
		await expect
			.poll(async () => (await botsToRecover(survivor.pool)).map((bot) => bot.botId), { timeout: 10_000 })
			.toContain("mailer");
		const outcome = await survivor.runner.wake("mailer", ACCOUNT, async (bot) => {
			await bot.harness.waitForIdle(context);
			return (await entriesOf(bot))
				.filter((entry) => ToolResultEntry.is(entry))
				.map((entry) => entry.model![0] as ToolResultMessage);
		});
		expect(sends).toEqual(["sent"]);
		const results = outcome.where === "here" ? outcome.result! : [];
		expect(results).toHaveLength(1);
		expect(results[0]!.isError).toBe(true);
		expect(JSON.stringify(results[0])).toContain("interrupted");
	}, 30_000);

	it("closes an idle bot and releases its lease, so another process may take it", async () => {
		const world = botWorld();
		world.faux.setResponses([fauxAssistantMessage([fauxText("done")])]);
		const first = await startProcess(world, { idleMs: 100 });
		await first.runner.wake("napper", ACCOUNT, async (bot) => {
			const root = await bot.harness.root(context);
			await (await root.submit({ type: "input", content: "hi", requestId: "m1" }, context)).wait(context);
		});
		await expect.poll(() => first.runner.running(), { timeout: 5_000 }).toEqual([]);
		const second = await startProcess(world, { idleMs: 60_000 });
		expect((await second.runner.wake("napper", ACCOUNT)).where).toBe("here");
	});

	it("keeps a bot open while work through wake runs longer than its idle time", async () => {
		const world = botWorld();
		const first = await startProcess(world, { idleMs: 50 });
		// Past the idle time, then the harness is used: closing under the work would end its session.
		const outcome = await first.runner.wake("slowpoke", ACCOUNT, async (bot) => {
			await new Promise((resolve) => setTimeout(resolve, 300));
			return (await bot.harness.root(context)).id;
		});
		expect(outcome.where).toBe("here");
		// Once the work is done, the idle close goes ahead.
		await expect.poll(() => first.runner.running(), { timeout: 5_000 }).toEqual([]);
	});

	it("drains: a stopping process closes its bots and hands their leases back", async () => {
		const world = botWorld();
		const first = await startProcess(world, { idleMs: 60_000 });
		await first.runner.wake("drained", ACCOUNT);
		expect(first.runner.running()).toEqual(["drained"]);
		await first.runner.drain();
		expect(first.runner.running()).toEqual([]);
		expect((await first.runner.wake("drained", ACCOUNT)).where).toBe("elsewhere");
		const second = await startProcess(world, { idleMs: 60_000 });
		expect((await second.runner.wake("drained", ACCOUNT)).where).toBe("here");
	});

	it("keeps one alarm job per bot, at the earliest time, and removes it when nothing is due", async () => {
		const jobs = await openJobAdder(database.runtimeUrl);
		const owner = new pg.Client({ connectionString: database.ownerUrl });
		await owner.connect();
		try {
			const bot = { botId: "alarmed", accountId: ACCOUNT };
			const now = Date.now();
			await armBotAlarm(jobs, bot, { active: false, at: now + 60 * 60_000 }, [], now);
			await armBotAlarm(jobs, bot, { active: false, at: now + 30 * 60_000 }, [], now);
			await armBotAlarm(jobs, bot, { active: false, at: now + 45 * 60_000 }, [now + 20 * 60_000], now);
			const pending = await owner.query<{ run_at: Date }>(
				"SELECT run_at FROM graphile_worker._private_jobs WHERE key = 'bot-alarm:alarmed'",
			);
			expect(pending.rows).toHaveLength(1);
			expect(Math.abs(pending.rows[0]!.run_at.getTime() - (now + 20 * 60_000))).toBeLessThan(1_000);
			await armBotAlarm(jobs, bot, { active: false }, [], now);
			expect(
				(await owner.query("SELECT 1 FROM graphile_worker._private_jobs WHERE key = 'bot-alarm:alarmed'")).rowCount,
			).toBe(0);
		} finally {
			await owner.end();
			await jobs.close();
		}
		expect(nextAlarm({ active: true }, [], 1_000, 60_000)).toBe(61_000);
		expect(nextAlarm({ active: false }, [], 1_000)).toBeUndefined();
	});
});
