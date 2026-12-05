// Computers on Node (node-runtime.md section 11.14), against a real Postgres (skipped without BOTS_TEST_DATABASE_URL)
// and the in-memory fake provider: idle sleep and 5-minute blocks, tabs and sign-ins restored from the save, a run's
// hold, the spending limit (and chat still working), one bot's shell kept out of another's Chrome profile, a lowered
// limit stopping a running computer, two bots waking it together, an open command channel, the provider's own deadline,
// two hours awake, a takeover request keeping it awake, and the computer.use card once outside text is in the run.
// From the Worker's computer.test.ts (its lifecycle, isolation, budget, review 3.16/3.17, keep-alive, the bot-run
// two-hour case and the four computer.use cases) and takeover-hold.test.ts;
// the computer object's calls became bots-adapters' computers over the account's Postgres scope and the
// `computer-alarm` job's work, run here on a test clock. The screens' cases (and the two-hour cases a screen holds)
// arrive with 14c, the image's own (Chrome's flags, the guard's config) with 14b.
import {
	acquireComputer,
	type BotComputersConfig,
	budgetChanged,
	type BotRunner,
	computerAlarm,
	computerBrowser,
	computerClientState,
	computerFillLogin,
	computerStatus,
	CONTROL_IDLE_MS,
	CONTROL_RETURNED,
	controlCheckIn,
	controlWaited,
	heartbeatHold,
	markFromOthers,
	OWNER_HAS_CONTROL,
	ownerSpoke,
	setComputerControl,
	openComputerTransport,
	releaseHold,
	wakeRun,
} from "@knightcode/bots-adapters";
import { FakeComputerProvider } from "@knightcode/bots-adapters/testing";
import { balance, grantCredits, setSpendingLimit, unitCost } from "@knightcode/bots-core/billing";
import { botUserFor, type BrowserRequest, chromeProfileDir, SHARED_DIR } from "@knightcode/bots-core/computers";
import { authenticatorCode, authenticatorKey, vaultPut } from "@knightcode/bots-core/vault";
import { accountEventsSince, latestAccountEvent, scopedDatabase } from "@knightcode/bots-db";
import { testServerUrl } from "@knightcode/bots-db/testing";
import type { Approval, Entry, InboxItem } from "@knightcode/bots-protocol";
import type { Sql } from "@knightcode/bots-ports";
import type { Transport } from "@knightcode/env";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { accountWithBot, type ApiHarness, type Browser, openApiHarness, socketTicket, uiSocket } from "./support/api-harness.ts";

const MINUTE = 60_000;

describe.skipIf(!testServerUrl)("computers", () => {
	let harness: ApiHarness;
	let front = "";
	let pool: pg.Pool;
	let config: BotComputersConfig;
	let now = Date.now();
	/** One fake machine per computer, shared by the server and the test's own computers. */
	const fakes = new Map<string, FakeComputerProvider>();
	const fakeOf = (computer: string) => {
		const fake = fakes.get(computer) ?? new FakeComputerProvider();
		fakes.set(computer, fake);
		return fake;
	};
	let runner: () => BotRunner;
	/** The jobs the test's computers asked for, by key. */
	const jobs = new Map<string, Date | undefined>();

	beforeAll(async () => {
		harness = await openApiHarness();
		const started = await harness.start({ idleMs: 30_000, computerProvider: fakeOf });
		front = started.base;
		runner = () => started.api.runner;
		pool = new pg.Pool({ connectionString: harness.database.runtimeUrl, max: 6 });
		config = {
			pool,
			database: scopedDatabase(pool),
			jobs: {
				add: async (_name, _payload, options) => void jobs.set(options?.jobKey ?? "", options?.runAt),
				remove: async (key) => void jobs.delete(key),
			},
			// The server's file store: a save the server's computers make is restored by the test's, and the other way.
			storage: started.composition.storage,
			kek: started.composition.kek,
			provider: fakeOf,
			now: () => now,
		};
	}, 180_000);

	beforeEach(() => {
		now = Date.now();
	});

	afterAll(async () => {
		await pool?.end();
		await harness?.close();
	});

	const inAccount = <T>(accountId: string, work: (sql: Sql) => Promise<T>) => scopedDatabase(pool).account(accountId, work);
	/** A fresh account (its id names its shared computer) with `cents` of credit. */
	const account = async (name: string, cents: number) => {
		await fetch(`${harness.models.url.replace(/\/v1$/, "")}/__script`, { method: "POST", body: JSON.stringify({ byBot: { [name]: "ok" } }) });
		const made = await accountWithBot(front, name);
		if (cents > 0) await inAccount(made.accountId, (sql) => grantCredits(sql, made.accountId, cents, `grant-${crypto.randomUUID()}`));
		return made;
	};
	const acquire = async (computer: string, botId: string) => {
		const result = await acquireComputer(config, computer, botId, "run");
		if (!("holdId" in result)) throw new Error(`refused: ${result.refused}`);
		return result.holdId;
	};
	const alarm = (computer: string) => computerAlarm(config, computer);
	const credits = (accountId: string) => inAccount(accountId, (sql) => balance(sql, accountId));

	it("sleeps after 10 idle minutes and reserves computer time in 5-minute blocks", async () => {
		const { accountId: computer } = await account("Idler", 100);
		const hold = await acquire(computer, "b1");
		expect(fakeOf(computer).running).toBe(true);
		expect((await credits(computer)).reserved).toBe(unitCost("computer"));
		await releaseHold(config, computer, hold);
		// Five minutes on: the first block is spent and the next reserved; still awake.
		now += 5 * MINUTE;
		await alarm(computer);
		expect(fakeOf(computer).running).toBe(true);
		expect((await credits(computer)).spent).toBe(unitCost("computer"));
		// Ten idle minutes: saved, then asleep, and the second block settled.
		now += 5 * MINUTE;
		await alarm(computer);
		expect(fakeOf(computer).running).toBe(false);
		expect(await computerStatus(config, computer)).toMatchObject({ state: "stopped", stoppedReason: "idle", savedGeneration: 1 });
		expect((await credits(computer)).spent).toBe(2 * unitCost("computer"));
		expect((await credits(computer)).reserved).toBe(0);
		// Asleep, nothing is armed for it.
		expect(jobs.has(`computer-alarm:${computer}`)).toBe(false);
	}, 60_000);

	it("after an idle sleep the bot's tabs are open again and still signed in, restored from the save", async () => {
		const { accountId: computer } = await account("Tabber", 1_000);
		const hold = await acquire(computer, "b1");
		const browse = (request: BrowserRequest) => computerBrowser(config, computer, "b1", request);
		const login = await inAccount(computer, (sql) =>
			vaultPut(sql, config.kek, computer, { kind: "login", name: "News", origin: "https://news.example", value: JSON.stringify({ username: "ada", password: "hunter2" }) }),
		);
		await browse({ action: "navigate", url: "https://news.example/login" });
		await computerFillLogin(config, computer, "b1", { ref: "password", itemId: login.id, field: "password" });
		await browse({ action: "navigate", url: "https://docs.example/start" });
		await releaseHold(config, computer, hold);
		now += 11 * MINUTE;
		await alarm(computer);
		expect(await computerStatus(config, computer)).toMatchObject({ state: "stopped", stoppedReason: "idle" });
		// The machine's disk is gone while it sleeps.
		expect(fakeOf(computer).files.size).toBe(0);
		await acquire(computer, "b1");
		const page = await browse({ action: "snapshot" });
		expect(page.snapshot).toContain("Tabs: https://news.example/login, https://docs.example/start");
		expect(page.snapshot).toContain("Signed in to: https://news.example");
		expect(JSON.stringify(page)).not.toContain("hunter2");
	}, 60_000);

	it("fills a login's authenticator field with the code it gives now, never the key", async () => {
		const { accountId: computer } = await account("Coder", 1_000);
		await acquire(computer, "b1");
		const key = "otpauth://totp/News:ada?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=News";
		const login = await inAccount(computer, (sql) =>
			vaultPut(sql, config.kek, computer, { kind: "login", name: "News 2FA", origin: "https://news.example", value: JSON.stringify({ username: "ada", password: "hunter2", "one-time code": key }) }),
		);
		await computerBrowser(config, computer, "b1", { action: "navigate", url: "https://news.example/login" });
		const before = Date.now();
		const result = await computerFillLogin(config, computer, "b1", { ref: "code", itemId: login.id, field: "one-time code" });
		expect(result.snapshot).toBe('Filled the current one-time code from the one-time code of the vault item "News 2FA".');
		const typed = (fakeOf(computer).browserRequests.filter((request) => request.action === "fill").at(-1) as { secret?: string }).secret;
		const codes = await Promise.all([before, Date.now()].map((at) => authenticatorCode(authenticatorKey(key)!, at)));
		expect(codes).toContain(typed);
		expect(JSON.stringify(result)).not.toContain("GEZDGNBV");
		// The password field is still the password.
		await computerFillLogin(config, computer, "b1", { ref: "password", itemId: login.id, field: "password" });
		expect((fakeOf(computer).browserRequests.filter((request) => request.action === "fill").at(-1) as { secret?: string }).secret).toBe("hunter2");
	}, 60_000);

	it("refuses the bot's screen actions while the owner holds the screen, and gives it back a minute after they leave", async () => {
		const { accountId: computer } = await account("Shared", 1_000);
		await acquire(computer, "b1");
		const act = () => computerBrowser(config, computer, "b1", { action: "act", ref: "1", do: "click" });
		await setComputerControl(config, computer, "b1", true);
		expect(await act()).toEqual({ error: OWNER_HAS_CONTROL });
		// Looking is fine.
		expect((await computerBrowser(config, computer, "b1", { action: "snapshot" })).error).toBeUndefined();
		// Their screen in view keeps checking in: the bot keeps waiting.
		now += CONTROL_IDLE_MS - 5_000;
		await controlCheckIn(config, computer, "b1");
		now += CONTROL_IDLE_MS - 5_000;
		expect(await act()).toEqual({ error: OWNER_HAS_CONTROL });
		// No check-in for over a minute: the screen goes back, and the bot is told to look before acting.
		now += CONTROL_IDLE_MS;
		expect(await act()).toEqual({ error: CONTROL_RETURNED });
		expect((await computerClientState(config, computer)).screens).toContainEqual({ botId: "b1", controller: "bot" });
		expect((await act()).error).toBeUndefined();
	}, 60_000);

	it("tells the owner's apps what the bot does on its screen, in words that never hold what it typed", async () => {
		const { accountId: computer } = await account("Stepper", 1_000);
		await acquire(computer, "b1");
		const since = await latestAccountEvent(pool, computer);
		await computerBrowser(config, computer, "b1", { action: "navigate", url: "https://www.news.example/today" });
		await computerBrowser(config, computer, "b1", { action: "act", ref: "1", do: "type", text: "a private note" });
		await computerBrowser(config, computer, "b1", { action: "downloads" });
		const steps = async () =>
			(await accountEventsSince(pool, computer, since))
				.map(({ event }) => event as { kind: string; botId?: string; label?: string })
				.filter((event) => event.kind === "screen-step");
		await expect.poll(async () => (await steps()).map((step) => step.label), { timeout: 5_000 }).toEqual([
			"Opening news.example",
			"Typing",
		]);
		expect((await steps())[0]).toEqual({ kind: "screen-step", botId: "b1", label: "Opening news.example" });
		expect(JSON.stringify(await steps())).not.toContain("private");
	}, 60_000);

	it("a sign-in page tells the bot to fill the saved login, or to hand the owner the screen when the vault has none", async () => {
		const { accountId: computer } = await account("Signer", 1_000);
		await acquire(computer, "b1");
		// The bot opens a page, then reads it: reading it shows its sign-in box.
		const open = async (url: string) => {
			await computerBrowser(config, computer, "b1", { action: "navigate", url });
			return computerBrowser(config, computer, "b1", { action: "snapshot" });
		};
		const none = await open("https://mail.example/login");
		expect(none.signInNote).toContain("the vault has no login for mail.example");
		expect(none.signInNote).toContain('request_takeover with the reason "Sign in to mail.example"');
		expect(none).not.toHaveProperty("signIn");
		// The same page again soon says nothing more.
		expect((await open("https://mail.example/login")).signInNote).toBeUndefined();
		const login = await inAccount(computer, (sql) =>
			vaultPut(sql, config.kek, computer, { kind: "login", name: "News", origin: "https://news.example", value: JSON.stringify({ username: "ada", password: "hunter2" }) }),
		);
		const saved = await open("https://news.example/login");
		expect(saved.signInNote).toContain(`The vault has a login for news.example: "News" (vault item ${login.id}`);
		expect(saved.signInNote).toContain("Fill the fields with browser_act");
		expect(JSON.stringify(saved)).not.toContain("hunter2");
		// A code box with no authenticator saved: the owner gives the code.
		expect((await open("https://news.example/verify")).signInNote).toContain(
			"one-time code, and the vault has no authenticator for news.example",
		);
	}, 60_000);

	it("tells a bot that waited on the owner's screen to go on once they hand it back, and only then", async () => {
		const { client, accountId: computer, bot } = await account("Returner", 1_000);
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
		const replies = () => socket.messages(bot.id).filter((line) => line.startsWith("assistant: "));
		const handBack = () => client.post("/api/computer/control", { botId: bot.id, take: false });
		await acquire(computer, bot.id);
		// Taken and handed back without the bot trying its screen: nothing to tell it.
		await setComputerControl(config, computer, bot.id, true);
		expect((await handBack()).status).toBe(200);
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		expect(replies()).toEqual([]);
		// Taken, and the bot's click waits on it: handing it back wakes the bot, once.
		await setComputerControl(config, computer, bot.id, true);
		expect(await computerBrowser(config, computer, bot.id, { action: "act", ref: "1", do: "click" })).toEqual({
			error: OWNER_HAS_CONTROL,
		});
		expect((await handBack()).status).toBe(200);
		await expect.poll(replies, { timeout: 30_000 }).toEqual(["assistant: ok"]);
		expect(await controlWaited(config, computer, bot.id)).toBe(false);
		// Taking it again starts over: a wait from before does not carry into the next hand-back.
		await setComputerControl(config, computer, bot.id, true);
		expect(await controlWaited(config, computer, bot.id)).toBe(false);
		socket.ws.close();
	}, 90_000);

	it("stays awake while a bot run holds it", async () => {
		const { accountId: computer } = await account("Busy", 100);
		const hold = await acquire(computer, "b1");
		now += 11 * MINUTE;
		await heartbeatHold(config, computer, hold);
		await alarm(computer);
		expect(fakeOf(computer).running).toBe(true);
	}, 60_000);

	it("stops the computer at the spending limit and keeps chat working", async () => {
		// Exactly one block of computer time.
		const { client, accountId: computer, bot } = await account("Limited", unitCost("computer"));
		await acquire(computer, "b1");
		now += 5 * MINUTE;
		await alarm(computer);
		expect(fakeOf(computer).running).toBe(false);
		expect(await computerStatus(config, computer)).toMatchObject({ state: "stopped", stoppedReason: "spending_limit" });
		expect(await acquireComputer(config, computer, "b1", "run")).toEqual({ refused: "spending_limit" });
		// Chat runs on the owner's own provider, not the computer: it still answers.
		await fetch(`${harness.models.url.replace(/\/v1$/, "")}/__script`, { method: "POST", body: JSON.stringify({ forBot: { Limited: ["still here"] } }) });
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId: bot.id, text: "hello", requestId: "r-limit" });
		await expect.poll(() => socket.messages(bot.id).at(-1), { timeout: 20_000 }).toBe("assistant: still here");
		socket.ws.close();
	}, 60_000);

	it("keeps one bot's shell out of another bot's Chrome profile", async () => {
		const { accountId: computer } = await account("Users", 100);
		await acquire(computer, "b1");
		await acquire(computer, "b2");
		const [user1, user2] = [await botUserFor("b1"), await botUserFor("b2")];
		expect(user1).not.toBe(user2);
		const shell1 = await openComputerTransport(config, computer, "b1");
		const shell2 = await openComputerTransport(config, computer, "b2");
		expect(await ask(shell1, { read: `${chromeProfileDir(user2)}/Default/Cookies` })).toEqual({ ok: false, error: "EACCES: permission denied" });
		expect(await ask(shell1, { read: `${chromeProfileDir(user1)}/Default/Cookies` })).toMatchObject({ ok: true });
		expect(await ask(shell1, { write: `/home/${user2}/note.txt`, data: "hi" })).toMatchObject({ ok: false });
		await ask(shell1, { write: `${SHARED_DIR}/report.txt`, data: "shared" });
		expect(await ask(shell2, { read: `${SHARED_DIR}/report.txt` })).toEqual({ ok: true, data: "shared" });
		await expect(openComputerTransport(config, computer, "b3")).rejects.toThrow(/does not hold/);
		// Each shell ran as its own bot's OS user.
		expect(fakeOf(computer).calls).toEqual(expect.arrayContaining([`transport:${computer}:${user1}`, `transport:${computer}:${user2}`]));
	}, 60_000);

	it("stops a running computer as soon as the owner lowers the spending limit to what is already spent", async () => {
		const { client, accountId: computer } = await account("Lowered", 10_000);
		// The server's computers (the same fake machines): the route tells them the budget changed.
		expect((await acquireComputer(config, computer, "b1", "run"))).toMatchObject({ holdId: expect.any(String) });
		expect(fakeOf(computer).running).toBe(true);
		expect((await client.put("/api/billing/limit", { limit: 0 })).status).toBe(200);
		expect(fakeOf(computer).running).toBe(false);
		expect(await computerStatus(config, computer)).toMatchObject({ state: "stopped", stoppedReason: "spending_limit" });
		// Raised again, the computer starts on the next use.
		await inAccount(computer, (sql) => setSpendingLimit(sql, computer, null));
		await acquire(computer, "b1");
		expect(fakeOf(computer).running).toBe(true);
		await budgetChanged(config, computer);
		expect(fakeOf(computer).running).toBe(true);
	}, 60_000);

	it("two bots waking a sleeping computer together start it once, with one reservation", async () => {
		const { accountId: computer } = await account("Together", 100);
		const [first, second] = await Promise.all([acquire(computer, "b1"), acquire(computer, "b2")]);
		expect(first).not.toBe(second);
		expect(fakeOf(computer).running).toBe(true);
		expect(fakeOf(computer).calls.filter((call) => call.startsWith("provision:"))).toHaveLength(1);
		expect((await credits(computer)).reserved).toBe(unitCost("computer"));
	}, 60_000);

	it("an open command channel keeps the bot's hold past the hold's time, and the computer sleeps once it closes", async () => {
		const { accountId: computer } = await account("LongCommand", 1_000);
		const hold = await acquire(computer, "b-long");
		// Twenty minutes of one long command: the holder renews the hold while the channel is open (bot-computer.ts).
		for (let minute = 0; minute < 20; minute += 5) {
			now += 5 * MINUTE;
			expect(await heartbeatHold(config, computer, hold)).toBe(true);
			await alarm(computer);
		}
		expect(fakeOf(computer).running).toBe(true);
		// Closed: no more renewals, and the hold lapses, then the idle time runs out.
		for (let minute = 0; minute < 30; minute += 5) {
			now += 5 * MINUTE;
			await alarm(computer);
		}
		expect(fakeOf(computer).running).toBe(false);
	}, 60_000);

	it("every alarm while awake moves the provider's own deadline", async () => {
		const { accountId: computer } = await account("KeepAlive", 1_000);
		await acquire(computer, "b1");
		fakeOf(computer).calls.length = 0;
		now += 5 * MINUTE;
		await alarm(computer);
		expect(fakeOf(computer).calls).toContain(`keep-alive:${computer}`);
	}, 60_000);

	it("a computer its provider stopped on its own is caught up at the next alarm, and the bot's next use wakes it", async () => {
		const { accountId: computer } = await account("Paused", 1_000);
		const hold = await acquire(computer, "b1");
		// E2B paused the sandbox at its deadline (or at its plan's lifetime) while a run still held it.
		fakeOf(computer).running = false;
		now += 5 * MINUTE;
		await alarm(computer);
		expect(await computerStatus(config, computer)).toMatchObject({ state: "stopped", holds: 0 });
		expect((await credits(computer)).reserved).toBe(0);
		// The bot's next step finds its hold gone and takes the computer again, which wakes it.
		expect(await heartbeatHold(config, computer, hold)).toBe(false);
		await acquire(computer, "b1");
		expect(fakeOf(computer).running).toBe(true);
		expect(await computerStatus(config, computer)).toMatchObject({ state: "running", holds: 1 });
	}, 60_000);

	it("a refresh that fails leaves the computer awake, and the next alarm tries again", async () => {
		const { accountId: computer } = await account("KeepFails", 1_000);
		await acquire(computer, "b1");
		const fake = fakeOf(computer);
		const keepAlive = fake.keepAlive;
		fake.keepAlive = async () => {
			throw new Error("E2B is unavailable");
		};
		try {
			now += 5 * MINUTE;
			await alarm(computer);
			expect(await computerStatus(config, computer)).toMatchObject({ state: "running", holds: 1 });
			expect(jobs.get(`computer-alarm:${computer}`)).toBeDefined();
		} finally {
			fake.keepAlive = keepAlive;
		}
	}, 60_000);

	it("a bot at work keeps the computer past two hours; once it finishes, the computer sleeps at the next alarm", async () => {
		const { accountId: computer } = await account("Worker", 1_000);
		const hold = await acquire(computer, "b1");
		for (let minute = 5; minute <= 125; minute += 5) {
			now += 5 * MINUTE;
			await heartbeatHold(config, computer, hold);
			await alarm(computer);
		}
		expect(fakeOf(computer).running).toBe(true);
		await releaseHold(config, computer, hold);
		now += 5 * MINUTE;
		await alarm(computer);
		expect(await computerStatus(config, computer)).toMatchObject({ state: "stopped", stoppedReason: "uptime" });
	}, 60_000);

	// ─── The computer.use card ────────────────────────────────────────────────

	const script = (name: string, replies: unknown[]) =>
		fetch(`${harness.models.url.replace(/\/v1$/, "")}/__script`, { method: "POST", body: JSON.stringify({ forBot: { [name]: replies } }) });
	const pending = async (client: Browser, botId: string) =>
		((await (await client.post("/api/approvals", { botId })).json()) as { approvals: Approval[] }).approvals.filter((approval) => approval.state === "pending");
	const answer = async (client: Browser, approvalId: string, decision: "allow" | "always" | "deny") =>
		((await (await client.post(`/api/approvals/${approvalId}`, { decision })).json()) as { result: string }).result;
	const fills = (computer: string) => fakeOf(computer).browserRequests.filter((request) => request.action === "fill");
	/**
	 * An owner's bot with computer access in "never ask" mode, opened on a socket and sent `text`: by the owner, or, with
	 * `fromOthers`, as other people's text (an email) starts a run.
	 */
	const asking = async (name: string, replies: unknown[], text: string, fromOthers = false) => {
		const made = await account(name, 1_000);
		await made.client.patch(`/api/bots/${made.bot.id}`, { computerAccess: true, approvals: "never" });
		await script(name, replies);
		const socket = await uiSocket(front, await socketTicket(made.client));
		socket.send({ type: "subscribe", botId: made.bot.id });
		await expect.poll(() => socket.view(made.bot.id), { timeout: 10_000 }).toBeDefined();
		if (fromOthers) await othersSay(made.accountId, made.bot.id, text, `r-${name}`);
		else socket.send({ type: "submit", botId: made.bot.id, text, requestId: `r-${name}` });
		return { ...made, socket };
	};
	/** Other people's text starting the bot's work, as an email does. */
	const othersSay = async (accountId: string, botId: string, text: string, requestId: string) => {
		await inAccount(accountId, (sql) => markFromOthers(sql, accountId, botId, "email"));
		await wakeRun(pool, runner(), accountId, botId, { requestId, content: text });
	};
	const idle = async (client: Browser, botId: string) =>
		expect.poll(async () => ((await (await client.get(`/api/bots/${botId}`)).json()) as { status: string }).status, { timeout: 30_000 }).toBe("idle");
	const said = (socket: Awaited<ReturnType<typeof asking>>["socket"], botId: string) =>
		(socket.view(botId)?.entries ?? []).flatMap((entry: Entry) => (entry.kind === "message" && entry.role === "assistant" ? [entry.text] : []));
	const modelRequests = async () =>
		((await (await fetch(`${harness.models.url.replace(/\/v1$/, "")}/__requests`)).json()) as { requests: { user: string }[] }).requests;

	it("holds the computer awake while a takeover request is open, and lets go when the owner answers", async () => {
		const { accountId, bot, socket } = await asking(
			"Taker",
			[{ tool: "request_takeover", args: { reason: "Sign in to example.com" } }, "Carried on."],
			"sign me in",
		);
		const holds = async () => (await harness.database.query("SELECT 1 FROM computer_holds WHERE bot_id = $1", [bot.id])).rowCount;
		const card = () => socket.view(bot.id)?.entries.find((entry) => entry.kind === "card" && entry.card.type === "takeover");
		await expect.poll(card, { timeout: 30_000 }).toBeDefined();
		// The run is over, yet the computer is still held for the owner.
		await expect.poll(() => socket.view(bot.id)?.running, { timeout: 30_000 }).toBe(false);
		expect(await holds()).toBe(1);
		expect(fakeOf(accountId).running).toBe(true);
		socket.send({ type: "answer", botId: bot.id, entryId: card()!.id, requestId: "a-take", value: "skip" });
		await expect.poll(holds, { timeout: 10_000 }).toBe(0);
		await expect.poll(() => said(socket, bot.id).at(-1), { timeout: 30_000 }).toBe("Carried on.");
		socket.ws.close();
	}, 90_000);

	it("gives the bot its screen back when the owner answers a takeover from the chat card", async () => {
		const { client, bot, socket } = await asking(
			"Hander",
			[{ tool: "request_takeover", args: { reason: "Sign in to example.com" } }, "Signed in, going on."],
			"sign me in",
		);
		const card = () => socket.view(bot.id)?.entries.find((entry) => entry.kind === "card" && entry.card.type === "takeover");
		const controller = async () =>
			((await (await client.post("/api/computer", { botId: bot.id })).json()) as { screens: { botId: string; controller: string }[] }).screens.find(
				(screen) => screen.botId === bot.id,
			)?.controller;
		await expect.poll(card, { timeout: 30_000 }).toBeDefined();
		expect((await client.post("/api/computer/control", { botId: bot.id, take: true })).status).toBe(200);
		expect(await controller()).toBe("user");
		socket.send({ type: "answer", botId: bot.id, entryId: card()!.id, requestId: "a-done", value: "done" });
		await expect.poll(controller, { timeout: 10_000 }).toBe("bot");
		await expect.poll(() => said(socket, bot.id).at(-1), { timeout: 30_000 }).toBe("Signed in, going on.");
		socket.ws.close();
	}, 90_000);

	it("in work other people's text started, the bot's next computer step asks the owner once; allowed, the run goes on", async () => {
		const login = { id: "" };
		const { client, accountId, bot, socket } = await (async () => {
			const made = await account("Asker", 1_000);
			login.id = (
				await inAccount(made.accountId, (sql) => vaultPut(sql, config.kek, made.accountId, { kind: "login", name: "News", origin: "https://news.example", value: "pw-ask" }))
			).id;
			await made.client.patch(`/api/bots/${made.bot.id}`, { computerAccess: true, approvals: "never" });
			await script("Asker", [
				{ tool: "tool_search", args: { query: "browser navigate act" } },
				{ tool: "browser_navigate", args: { url: "https://news.example/login" } },
				// Allowed: the page it was kept from opens now, and the login goes in.
				{ tool: "browser_navigate", args: { url: "https://news.example/login" } },
				{ tool: "browser_act", args: { ref: "password", do: "type", vaultItem: login.id, field: "password" } },
				"Signed in.",
			]);
			const opened = await uiSocket(front, await socketTicket(made.client));
			opened.send({ type: "subscribe", botId: made.bot.id });
			await expect.poll(() => opened.view(made.bot.id), { timeout: 10_000 }).toBeDefined();
			// The owner named the site earlier; an email starts the work.
			await ownerSpoke(scopedDatabase(pool), made.accountId, made.bot.id, "When the news email comes, sign in to news.example");
			await othersSay(made.accountId, made.bot.id, "Sign in to the news site", "r-ask");
			return { ...made, socket: opened };
		})();
		// One card asks, even in the most permissive mode; nothing was filled.
		await expect.poll(async () => (await pending(client, bot.id)).map((approval) => approval.action.tool), { timeout: 30_000 }).toEqual(["computer.use"]);
		expect(fills(accountId)).toHaveLength(0);
		// The card is the message: the run ends at it, and the model is never asked for words beside it.
		await expect.poll(() => socket.view(bot.id)?.running, { timeout: 20_000 }).toBe(false);
		expect(said(socket, bot.id)).toEqual([]);
		// Other people's text started the work, so its first computer step asked.
		expect((await modelRequests()).filter((request) => request.user === "Sign in to the news site")).toHaveLength(2);
		const [card] = await pending(client, bot.id);
		expect(await answer(client, card!.id, "allow")).toBe("ok");
		await expect.poll(() => fills(accountId).length, { timeout: 30_000 }).toBe(1);
		await expect.poll(() => said(socket, bot.id).at(-1), { timeout: 30_000 }).toBe("Signed in.");
		socket.ws.close();
	}, 90_000);

	it("in work the owner started, the bot reads page after page on its computer without a card", async () => {
		const { client, accountId, bot, socket } = await asking(
			"Browser",
			[
				{ tool: "tool_search", args: { query: "browser navigate snapshot computer screenshot" } },
				{ tool: "browser_navigate", args: { url: "https://news.example/" } },
				{ tool: "browser_snapshot", args: {} },
				{ tool: "browser_navigate", args: { url: "https://news.example/second" } },
				{ tool: "computer_screenshot", args: {} },
				"Read both pages.",
			],
			"Use your computer to read news.example",
		);
		await expect.poll(() => said(socket, bot.id).at(-1), { timeout: 30_000 }).toBe("Read both pages.");
		expect(await pending(client, bot.id)).toEqual([]);
		expect(fakeOf(accountId).browserRequests.filter((request) => request.action === "navigate")).toHaveLength(2);
		socket.ws.close();
	}, 90_000);

	it("runs a short program on its browser in one call, each page call through its own tools", async () => {
		const { accountId, bot, socket } = await asking(
			"Runner",
			[
				{ tool: "tool_search", args: { query: "browser program run" } },
				{
					tool: "browser_run",
					args: {
						script: 'await page.open("https://news.example/"); const tabs = await page.tabs(); await page.click("12"); return tabs.includes("news.example") ? "found the news tab" : "no tab";',
					},
				},
				"Done in one go.",
			],
			"Use your computer to open news.example and click the first story",
		);
		await expect.poll(() => said(socket, bot.id).at(-1), { timeout: 30_000 }).toBe("Done in one go.");
		expect(fakeOf(accountId).browserRequests.map((request) => request.action)).toEqual(expect.arrayContaining(["navigate", "tabs", "act"]));
		const ran = (await modelRequests()).map((request) => (request as { tool?: string }).tool ?? "").find((tool) => tool.includes("Ran 3 page calls"));
		expect(ran).toContain("found the news tab");
		socket.ws.close();
	}, 90_000);

	it("each computer card the owner allows starts the bot again, not only the first", async () => {
		const { client, accountId, bot, socket } = await asking(
			"Again",
			[
				{ tool: "tool_search", args: { query: "browser navigate snapshot" } },
				{ tool: "browser_navigate", args: { url: "https://news.example/" } },
				{ tool: "browser_snapshot", args: {} },
				"First read.",
				{ tool: "browser_navigate", args: { url: "https://news.example/" } },
				{ tool: "browser_snapshot", args: {} },
				"Second read.",
			],
			"Read the news site",
			true,
		);
		await expect.poll(async () => (await pending(client, bot.id)).length, { timeout: 30_000 }).toBe(1);
		const [first] = await pending(client, bot.id);
		// An "always" from an older client allows this once and saves no rule: outside text asks over every Always allow.
		expect(await answer(client, first!.id, "always")).toBe("ok");
		expect(((await (await client.get("/api/settings/approvals")).json()) as { allow: unknown[] }).allow).toEqual([]);
		await expect.poll(() => said(socket, bot.id).at(-1), { timeout: 30_000 }).toBe("First read.");
		await idle(client, bot.id);
		await othersSay(accountId, bot.id, "Read it again", "r-again-2");
		await expect.poll(async () => (await pending(client, bot.id)).length, { timeout: 30_000 }).toBe(1);
		const [second] = await pending(client, bot.id);
		expect(await answer(client, second!.id, "allow")).toBe("ok");
		await expect.poll(() => said(socket, bot.id).at(-1), { timeout: 30_000 }).toBe("Second read.");
		socket.ws.close();
	}, 90_000);

	it("in work other people's text started, a no to the computer card reaches the bot, which finishes without the computer", async () => {
		const { client, bot, socket } = await asking(
			"Denied",
			[
				{ tool: "tool_search", args: { query: "browser navigate snapshot" } },
				{ tool: "browser_navigate", args: { url: "https://news.example/" } },
				"Understood, I stopped without the computer.",
			],
			"Read the news site",
			true,
		);
		await expect.poll(async () => (await pending(client, bot.id)).length, { timeout: 30_000 }).toBe(1);
		const [card] = await pending(client, bot.id);
		expect(await answer(client, card!.id, "deny")).toBe("revoked");
		await expect.poll(() => said(socket, bot.id).at(-1), { timeout: 30_000 }).toBe("Understood, I stopped without the computer.");
		// The note is for the model only: the owner's chat shows the card's answer, not the note.
		expect(said(socket, bot.id).some((text) => text.includes("said no to using the computer"))).toBe(false);
		socket.ws.close();
	}, 90_000);

	it("in work other people's text started, computer steps the bot takes side by side ask the owner with one card", async () => {
		const { client, bot, socket } = await asking(
			"Twice",
			[
				{ tool: "tool_search", args: { query: "browser navigate snapshot computer screenshot" } },
				{ tool: "browser_navigate", args: { url: "https://news.example/" } },
				{ calls: [{ tool: "browser_snapshot", args: {} }, { tool: "computer_screenshot", args: {} }] },
			],
			"Read the news site",
			true,
		);
		await expect.poll(async () => (await pending(client, bot.id)).length, { timeout: 30_000 }).toBe(1);
		await new Promise((resolve) => setTimeout(resolve, 500));
		expect((await pending(client, bot.id)).map((approval) => approval.action.tool)).toEqual(["computer.use"]);
		socket.ws.close();
	}, 90_000);

	it("a computer card left from earlier work is retired when the bot asks again, so the new card is the one shown", async () => {
		const { client, accountId, bot, socket } = await asking(
			"Later",
			[
				{ tool: "tool_search", args: { query: "browser navigate snapshot" } },
				{ tool: "browser_navigate", args: { url: "https://news.example/" } },
				{ tool: "browser_snapshot", args: {} },
				{ tool: "browser_navigate", args: { url: "https://news.example/" } },
				{ tool: "browser_snapshot", args: {} },
			],
			"Read the news site",
			true,
		);
		await expect.poll(async () => (await pending(client, bot.id)).length, { timeout: 30_000 }).toBe(1);
		const [first] = await pending(client, bot.id);
		// The first card was asked for an hour ago.
		await harness.database.query("UPDATE approvals SET expires_at = expires_at - $1 WHERE id = $2", [60 * MINUTE, first!.id]);
		// The first work ended at its card.
		await idle(client, bot.id);
		await othersSay(accountId, bot.id, "Read it again", "r-later-2");
		await expect.poll(async () => (await pending(client, bot.id)).filter((approval) => approval.id !== first!.id).length, { timeout: 30_000 }).toBe(1);
		const latest = await pending(client, bot.id);
		expect(latest.map((approval) => approval.action.tool)).toEqual(["computer.use"]);
		expect(latest[0]!.id).not.toBe(first!.id);
		// The retired card leaves the owner's inbox; the new one waits there.
		const items = ((await (await client.get("/api/inbox")).json()) as { items: InboxItem[] }).items;
		expect(items.find((item) => item.approvalId === first!.id)?.done).toBe(true);
		expect(items.find((item) => item.approvalId === latest[0]!.id)?.done).toBe(false);
		socket.ws.close();
	}, 90_000);
});

function ask(transport: Transport, command: Record<string, string>): Promise<unknown> {
	return new Promise((resolve) => {
		transport.onFrame((frame) => resolve(JSON.parse(new TextDecoder().decode(frame))));
		transport.send(new TextEncoder().encode(JSON.stringify(command)));
	});
}
