// apps/bots/test/computer.test.ts
// The real ComputerObject over the fake provider (the Workers pool runs no containers; computer/test/image.test.sh
// covers the image itself).
import type { Transport } from "@knightcode/env";
import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { Principal } from "../src/auth/session.ts";
import type { BotObject } from "../src/bot/bot-object.ts";
import { setModelsFactory } from "../src/bot/models.ts";
import { type ComputerObject, fakeComputers, setComputerClock } from "../src/computer/computer-object.ts";
import { botUserFor, chromeProfileDir, SHARED_DIR } from "../src/computer/provider.ts";
import { ViewOnlyFilter } from "../src/computer/screens.ts";
import { hostsBlock, netguardConfig } from "../src/computer/abuse.ts";
import { chromeFlags } from "../computer/desktop/chrome-flags.ts";
import { unitCost } from "../src/user/balance.ts";
import { fakeModels } from "./fake-model.ts";

const MINUTE = 60_000;
let now = Date.now();
setComputerClock(() => now);
// Worker-level capability checks use wall time; each test starts the computer clock on the same instant.
beforeEach(() => { now = Date.now(); });
afterEach(() => setModelsFactory(undefined));

it("sleeps after 10 idle minutes and reserves computer time in 5-minute blocks", async () => {
	const account = "acct-idle";
	await grant(account, 100);
	const lease = await acquire(account, "b1");
	expect(fakeComputers.get(account)!.running).toBe(true);
	expect((await balance(account)).reserved).toBe(unitCost("computer"));
	await computer(account).release(lease);

	// Five minutes on: the first block is spent and the next reserved; still awake.
	now += 5 * MINUTE;
	await runDurableObjectAlarm(computer(account));
	expect(fakeComputers.get(account)!.running).toBe(true);
	expect((await balance(account)).spent).toBe(unitCost("computer"));

	// Ten idle minutes: saved, then asleep, and the second block settled.
	now += 5 * MINUTE;
	await runDurableObjectAlarm(computer(account));
	expect(fakeComputers.get(account)!.running).toBe(false);
	expect(await computer(account).status()).toMatchObject({ state: "stopped", stoppedReason: "idle", savedGeneration: 1 });
	expect((await balance(account)).spent).toBe(2 * unitCost("computer"));
	expect((await balance(account)).reserved).toBe(0);
});

it("after an idle sleep the bot's tabs are open again and still signed in, restored from the save", async () => {
	const account = "acct-tabs";
	await grant(account, 1_000);
	const lease = await acquire(account, "b1");
	const browse = (request: Parameters<ComputerObject["browser"]>[1]) => computer(account).browser("b1", request);
	const login = await user(account).vaultPut({ kind: "login", name: "News", origin: "https://news.example", value: JSON.stringify({ username: "ada", password: "hunter2" }) });
	await browse({ action: "navigate", url: "https://news.example/login" });
	await computer(account).fillLogin("b1", "password", login.id, "password");
	await browse({ action: "navigate", url: "https://docs.example/start" });
	await computer(account).release(lease);
	now += 11 * MINUTE;
	await runDurableObjectAlarm(computer(account));
	expect(await computer(account).status()).toMatchObject({ state: "stopped", stoppedReason: "idle" });
	// The container's disk is gone while it sleeps.
	expect(fakeComputers.get(account)!.files.size).toBe(0);
	await acquire(account, "b1");
	const page = await browse({ action: "snapshot" });
	expect(page.snapshot).toContain("Tabs: https://news.example/login, https://docs.example/start");
	expect(page.snapshot).toContain("Signed in to: https://news.example");
	expect(JSON.stringify(page)).not.toContain("hunter2");
});

it("stays awake while a bot run holds it", async () => {
	const account = "acct-busy";
	await grant(account, 100);
	const lease = await acquire(account, "b1");
	now += 11 * MINUTE;
	await computer(account).heartbeat(lease);
	await runDurableObjectAlarm(computer(account));
	expect(fakeComputers.get(account)!.running).toBe(true);
});

it("stops the computer at the spending limit and keeps chat working", async () => {
	const account = "acct-limit";
	// Exactly one block of computer time.
	await grant(account, unitCost("computer"));
	await acquire(account, "b1");
	now += 5 * MINUTE;
	await runDurableObjectAlarm(computer(account));
	expect(fakeComputers.get(account)!.running).toBe(false);
	expect(await computer(account).status()).toMatchObject({ state: "stopped", stoppedReason: "spending_limit" });
	expect(await computer(account).acquire("b1", "run")).toEqual({ refused: "spending_limit" });

	// Chat runs on the user's own provider, not the computer: it still answers.
	const models = fakeModels([{ text: "still here" }]);
	setModelsFactory(() => models);
	const principal: Principal = { accountId: account, workspaceId: account, client: "web" };
	const bot = env.BOT.get(env.BOT.idFromName("limit-bot"));
	await bot.claim(principal, { provider: "fake", modelId: "fake-model" });
	await bot.submit(principal, "hello", "r-limit");
	expect(await lastAnswer("limit-bot")).toBe("still here");
});

it("expires screen URLs, revokes them, and never lets a view send input", async () => {
	const account = "acct-screen";
	const principal: Principal = { accountId: account, workspaceId: account, client: "web" };
	const view = await computer(account).screenUrl(principal, "b1", "view");
	const token = view.url.split("/").pop()!;
	expect(await computer(account).checkScreen(token)).toMatchObject({ botId: "b1", mode: "view" });
	// Another account's computer does not honour it.
	expect(await computer("acct-other").checkScreen(token)).toBeUndefined();

	now += 5 * MINUTE + 1;
	expect(await computer(account).checkScreen(token)).toBeUndefined();
	const expired = await SELF.fetch(view.url, { headers: { upgrade: "websocket" } });
	expect(expired.status).toBe(403);

	const control = await computer(account).screenUrl(principal, "b1", "control");
	const controlToken = control.url.split("/").pop()!;
	expect(await computer(account).checkScreen(controlToken)).toMatchObject({ mode: "control" });
	await computer(account).revokeScreens("b1");
	expect(await computer(account).checkScreen(controlToken)).toBeUndefined();

	// A viewer's messages: the RFB handshake and pixel requests pass; keys, pointer and clipboard do not.
	const viewer = () => {
		const filter = new ViewOnlyFilter();
		expect(filter.feed(rfb("RFB 003.008\n"))).toHaveLength(12);
		expect(filter.feed(new Uint8Array([1, 1]))).toHaveLength(2);
		return filter;
	};
	const request = [3, 0, 0, 0, 0, 0, 4, 0, 3, 0];
	expect(viewer().feed(new Uint8Array(request))).toEqual(new Uint8Array(request));
	// A pixel request split across frames passes once whole.
	const split = viewer();
	expect(split.feed(new Uint8Array(request.slice(0, 4)))).toHaveLength(0);
	expect(split.feed(new Uint8Array(request.slice(4)))).toEqual(new Uint8Array(request));
	// Input while only watching is dropped, the connection kept: a click sent just after Stop must not end the stream.
	const inputs = [[5, 1, 0, 10, 0, 10], [4, 1, 0, 0, 0, 0, 0, 65], [6, 0, 0, 0, 0, 0, 0, 1, 120]];
	for (const input of inputs) expect(viewer().feed(new Uint8Array(input))).toHaveLength(0);
	// Review 3.6: a key event riding in the same frame as a valid pixel request does not get through.
	expect(viewer().feed(new Uint8Array([...request, 4, 1, 0, 0, 0, 0, 0, 65]))).toEqual(new Uint8Array(request));
	// Nor does one hidden in the handshake's frame.
	expect(new ViewOnlyFilter().feed(new Uint8Array([...rfb("RFB 003.008\n"), 1, 1, 4, 1, 0, 0, 0, 0, 0, 65]))).toHaveLength(14);
	// While the owner holds control the same connection passes input, split across frames or not.
	const controlled = viewer();
	for (const input of inputs) expect(controlled.feed(new Uint8Array(input), true)).toEqual(new Uint8Array(input));
	expect(controlled.feed(new Uint8Array([5, 1, 0]), true)).toHaveLength(0);
	expect(controlled.feed(new Uint8Array([10, 0, 10]), true)).toEqual(new Uint8Array([5, 1, 0, 10, 0, 10]));
	// A message no viewer sends still ends the connection.
	expect(viewer().feed(new Uint8Array([99, 0, 0, 0]))).toBeUndefined();
});

it("a noVNC view negotiates pixels without triggering forbidden clipboard or control exchanges", () => {
	const filter = new ViewOnlyFilter();
	filter.feed(new Uint8Array([...rfb("RFB 003.008\n"), 1, 1]));
	// noVNC offers ExtendedClipboard even in viewOnly mode. Fence and ContinuousUpdates also require extra replies.
	const offer = new Uint8Array([2, 0, 0, 5, 0, 0, 0, 0, 0xc0, 0xa1, 0xe5, 0xce, 0xff, 0xff, 0xfe, 0xc8, 0, 0, 0, 7, 0xff, 0xff, 0xfe, 0xc7]);
	const pixels = [3, 0, 0, 0, 0, 0, 4, 0, 3, 0];
	expect(filter.feed(offer.slice(0, 7))).toHaveLength(0);
	expect(filter.feed(new Uint8Array([...offer.slice(7), ...pixels]))).toEqual(
		new Uint8Array([2, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 7, ...pixels]),
	);
	// Negotiation is narrowed, not the input policy: clipboard data still does not get through while watching.
	expect(filter.feed(new Uint8Array([6, 0, 0, 0, 0, 0, 0, 1, 120]))).toHaveLength(0);
});

it("opening a screen serves a viewer and wakes the computer without leaking a lease", async () => {
	const account = "acct-viewer-page";
	await grant(account, 100);
	const principal: Principal = { accountId: account, workspaceId: account, client: "web" };
	expect((await computer(account).clientState()).status).toBe("sleeping");
	const view = await computer(account).screenUrl(principal, "b1", "view");
	const response = await SELF.fetch(view.url);
	expect(response.status).toBe(200);
	expect(response.headers.get("content-type")).toContain("text/html");
	expect(response.headers.get("cache-control")).toBe("no-store");
	expect(response.headers.get("referrer-policy")).toBe("no-referrer");
	expect(await response.text()).toContain(`${new URL(view.url).pathname}/assets/core/rfb-bundle.js`);
	expect(await computer(account).status()).toMatchObject({ state: "running", leases: 0 });
	expect((await balance(account)).reserved).toBe(unitCost("computer"));
});

it("reopening a screen restarts a lost container instead of trusting stored running state", async () => {
	const account = "acct-viewer-lost-container";
	await grant(account, 100);
	const principal: Principal = { accountId: account, workspaceId: account, client: "web" };
	const view = await computer(account).screenUrl(principal, "b1", "view");
	expect((await SELF.fetch(view.url)).status).toBe(200);
	await fakeComputers.get(account)!.stop(account);
	expect((await SELF.fetch(view.url)).status).toBe(200);
	expect(fakeComputers.get(account)!.running).toBe(true);
	expect(await computer(account).status()).toMatchObject({ state: "running", leases: 0 });
	expect(await balance(account)).toMatchObject({ spent: unitCost("computer"), reserved: unitCost("computer") });
});

it("a failed screen startup refunds its reservation and shows a retryable error", async () => {
	const account = "acct-viewer-failed-start";
	await grant(account, 100);
	const principal: Principal = { accountId: account, workspaceId: account, client: "web" };
	const view = await computer(account).screenUrl(principal, "b1", "view");
	const provider = fakeComputers.get(account)!;
	const provision = provider.provision;
	provider.provision = async (accountId) => {
		await provision.call(provider, accountId);
		throw new Error("container unavailable");
	};
	try {
		const response = await SELF.fetch(view.url);
		// 503, not 502: proxies in front (Cloudflare's tunnel) replace a 502 page with their own.
		expect(response.status).toBe(503);
		expect(await response.text()).toContain("Try again");
		expect((await balance(account)).reserved).toBe(0);
		expect(provider.running).toBe(false);
		expect(await computer(account).status()).toMatchObject({ state: "stopped", leases: 0 });
	} finally {
		provider.provision = provision;
	}
});

it("an unfunded screen shows a spending-limit error instead of a blank frame", async () => {
	const account = "acct-viewer-limit";
	const principal: Principal = { accountId: account, workspaceId: account, client: "web" };
	const view = await computer(account).screenUrl(principal, "b1", "view");
	const response = await SELF.fetch(view.url);
	expect(response.status).toBe(409);
	expect(response.headers.get("content-type")).toContain("text/html");
	expect(await response.text()).toContain("computer time");
	expect(await computer(account).status()).toMatchObject({ state: "stopped", leases: 0 });
});

it("revoked screen capabilities cannot load the viewer or its assets", async () => {
	const account = "acct-viewer-revoked";
	await grant(account, 100);
	const principal: Principal = { accountId: account, workspaceId: account, client: "web" };
	const view = await computer(account).screenUrl(principal, "b1", "view");
	await computer(account).revokeScreens("b1");
	for (const suffix of ["", "/assets/core/rfb.js"]) {
		const response = await SELF.fetch(`${view.url}${suffix}`);
		expect(response.status).toBe(403);
	}
	expect(await computer(account).status()).toMatchObject({ state: "stopped", leases: 0 });
	expect((await balance(account)).reserved).toBe(0);
});

it("screen assets cannot reach paths outside the noVNC modules", async () => {
	const account = "acct-viewer-assets";
	const principal: Principal = { accountId: account, workspaceId: account, client: "web" };
	const view = await computer(account).screenUrl(principal, "b1", "view");
	for (const path of ["etc/passwd", "core/%2e%2e%2f%2e%2e%2fetc/passwd.js", "core/rfb.js?file=/etc/passwd"]) {
		const response = await SELF.fetch(`${view.url}/assets/${path}`);
		// Query strings cannot change the asset selected; an asleep computer must not serve modules either.
		expect([404, 409]).toContain(response.status);
	}
	expect((await balance(account)).reserved).toBe(0);
});

it("keeps one bot's shell out of another bot's Chrome profile", async () => {
	const account = "acct-users";
	await grant(account, 100);
	await acquire(account, "b1");
	await acquire(account, "b2");
	const [user1, user2] = [await botUserFor("b1"), await botUserFor("b2")];
	expect(user1).not.toBe(user2);
	const replies = await runInDurableObject(computer(account), async (instance) => {
		const object = instance as unknown as ComputerObject;
		const shell1 = await object.openTransport("b1");
		const shell2 = await object.openTransport("b2");
		const results = {
			otherProfile: await ask(shell1, { read: `${chromeProfileDir(user2)}/Default/Cookies` }),
			ownProfile: await ask(shell1, { read: `${chromeProfileDir(user1)}/Default/Cookies` }),
			writeOtherHome: await ask(shell1, { write: `/home/${user2}/note.txt`, data: "hi" }),
			writeShared: await ask(shell1, { write: `${SHARED_DIR}/report.txt`, data: "shared" }),
			readShared: await ask(shell2, { read: `${SHARED_DIR}/report.txt` }),
		};
		const withoutLease = await object.openTransport("b3").then(
			() => "opened",
			(error: Error) => error.message,
		);
		return { ...results, withoutLease };
	});
	expect(replies.otherProfile).toEqual({ ok: false, error: "EACCES: permission denied" });
	expect(replies.ownProfile).toMatchObject({ ok: true });
	expect(replies.writeOtherHome).toMatchObject({ ok: false });
	expect(replies.readShared).toEqual({ ok: true, data: "shared" });
	expect(replies.withoutLease).toMatch(/does not hold/);
	// Each shell ran as its own bot's OS user.
	expect(fakeComputers.get(account)!.calls).toEqual(expect.arrayContaining([`transport:${account}:${user1}`, `transport:${account}:${user2}`]));
});

it("starts Chrome on loopback with WebRTC and QUIC kept to the proxy, and blocks mail and mining", () => {
	const direct = chromeFlags({ profileDir: "/home/bot_a/.config/chromium", debugPort: 9223, language: "de-DE" });
	expect(direct).toEqual(
		expect.arrayContaining([
			"--user-data-dir=/home/bot_a/.config/chromium",
			"--remote-debugging-address=127.0.0.1",
			"--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
			"--lang=de-DE",
		]),
	);
	expect(direct).not.toContain("--disable-quic");
	const proxied = chromeFlags({ profileDir: "/p", debugPort: 9223, proxy: "socks5://127.0.0.1:1080" });
	expect(proxied).toEqual(expect.arrayContaining(["--proxy-server=socks5://127.0.0.1:1080", "--disable-quic"]));
	expect(netguardConfig()).toMatch(/^port 25$/m);
	expect(hostsBlock()).toMatch(/^0\.0\.0\.0 xmr\.nanopool\.org$/m);
});

it("loads the knightcode-env client in the Workers runtime", async () => {
	const envModule = await import("@knightcode/env");
	expect(typeof envModule.webSocketTransport).toBe("function");
	expect(typeof envModule.RemoteExecutionEnv).toBe("function");
});

// ─── Helpers ────────────────────────────────────────────────────────────────

const computer = (account: string) => env.COMPUTER.get(env.COMPUTER.idFromName(account));
it("stops a running computer as soon as the user lowers the spending limit to what is already spent", async () => {
	const account = "acct-lowered";
	await grant(account, 10_000);
	await acquire(account, "b1");
	expect(fakeComputers.get(account)!.running).toBe(true);
	await runInDurableObject(user(account), (instance) => (instance as unknown as { setSpendingLimitDollars(limit: number): Promise<unknown> }).setSpendingLimitDollars(0));
	expect(fakeComputers.get(account)!.running).toBe(false);
	expect(await computer(account).status()).toMatchObject({ state: "stopped", stoppedReason: "spending_limit" });
	// Raised again, the computer starts on the next use.
	await user(account).setSpendingLimit(null);
	await acquire(account, "b1");
	expect(fakeComputers.get(account)!.running).toBe(true);
});

it("after the bot reads a page, its next computer step asks the owner once; allowed, the run goes on", async () => {
	const principal: Principal = { accountId: "acct-ask", workspaceId: "acct-ask", client: "web" };
	await grant(principal.accountId, 1_000);
	const login = await user(principal.accountId).vaultPut({ kind: "login", name: "News", origin: "https://news.example", value: "pw-ask" });
	const models = fakeModels([
		{ toolCall: { name: "browser_navigate", args: { url: "https://news.example/login" } } },
		{ toolCall: { name: "browser_act", args: { ref: "password", do: "type", vaultItem: login.id, field: "password" } } },
		{ text: "I asked to keep going." },
		// The memory pass after the first run.
		{ text: "[]" },
		{ toolCall: { name: "browser_act", args: { ref: "password", do: "type", vaultItem: login.id, field: "password" } } },
		{ text: "Signed in." },
	]);
	setModelsFactory(() => models);
	const bot = env.BOT.get(env.BOT.idFromName("ask-bot"));
	await bot.claim(principal, { provider: "fake", modelId: "fake-model" });
	await bot.updateSettings(principal, { computerAccess: true, approvals: "never" });
	await bot.submit(principal, "Sign in to the news site", "r-ask");
	// The card is the message: the words the model added beside it are dropped.
	expect(await lastAnswer("ask-bot")).toBe("");
	// Nothing was filled; one card asks, even in the most permissive mode.
	const fills = () => fakeComputers.get(principal.accountId)!.browserRequests.filter((request) => request.action === "fill");
	expect(fills()).toHaveLength(0);
	const pending = await bot.pendingApprovals(principal);
	expect(pending.map((approval) => approval.action.tool)).toEqual(["computer.use"]);
	expect(await bot.answerApproval(principal, pending[0]!.id, "allow")).toBe("ok");
	const deadline = Date.now() + 4_000;
	while (fills().length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
	expect(fills()).toHaveLength(1);
	expect(await lastAnswer("ask-bot")).toBe("Signed in.");
}, 20_000);

it("after the bot reads a page, a no to the computer card reaches the bot, which finishes without the computer", async () => {
	const principal: Principal = { accountId: "acct-ask-no", workspaceId: "acct-ask-no", client: "web" };
	await grant(principal.accountId, 1_000);
	const models = fakeModels([
		{ toolCall: { name: "browser_navigate", args: { url: "https://news.example/" } } },
		{ toolCall: { name: "browser_snapshot", args: {} } },
		{ text: "Waiting for the owner." },
		{ text: "[]" },
		{ text: "Understood, I stopped without the computer." },
	]);
	setModelsFactory(() => models);
	const bot = env.BOT.get(env.BOT.idFromName("ask-no-bot"));
	await bot.claim(principal, { provider: "fake", modelId: "fake-model" });
	await bot.updateSettings(principal, { computerAccess: true, approvals: "never" });
	await bot.submit(principal, "Read the news site", "r-ask-no");
	// The card is the message: the words the model added beside it are dropped.
	expect(await lastAnswer("ask-no-bot")).toBe("");
	const [card] = await bot.pendingApprovals(principal);
	expect(await bot.answerApproval(principal, card!.id, "deny")).toBe("revoked");
	for (let i = 0; i < 200 && (await lastAnswer("ask-no-bot")) !== "Understood, I stopped without the computer."; i++)
		await new Promise((resolve) => setTimeout(resolve, 20));
	expect(await lastAnswer("ask-no-bot")).toBe("Understood, I stopped without the computer.");
	// The note is for the model only: the owner's chat shows the card's answer, not the note.
	const texts = (await bot.history(principal)).entries.flatMap((entry) => (entry.kind === "message" ? [entry.text] : []));
	expect(texts.some((text) => text.includes("said no to using the computer"))).toBe(false);
}, 20_000);

it("after the bot reads a page, computer steps it takes side by side ask the owner with one card", async () => {
	const principal: Principal = { accountId: "acct-ask-twice", workspaceId: "acct-ask-twice", client: "web" };
	await grant(principal.accountId, 1_000);
	const models = fakeModels([
		{ toolCall: { name: "browser_navigate", args: { url: "https://news.example/" } } },
		{ toolCalls: [{ name: "browser_snapshot", args: {} }, { name: "computer_screenshot", args: {} }] },
		{ text: "Waiting for the owner." },
		{ text: "[]" },
	]);
	setModelsFactory(() => models);
	const bot = env.BOT.get(env.BOT.idFromName("ask-twice-bot"));
	await bot.claim(principal, { provider: "fake", modelId: "fake-model" });
	await bot.updateSettings(principal, { computerAccess: true, approvals: "never" });
	await bot.submit(principal, "Read the news site", "r-ask-twice");
	// The card is the message: the words the model added beside it are dropped.
	expect(await lastAnswer("ask-twice-bot")).toBe("");
	expect((await bot.pendingApprovals(principal)).map((approval) => approval.action.tool)).toEqual(["computer.use"]);
}, 20_000);

it("a computer card left from earlier work is retired when the bot asks again, so the new card is the one shown", async () => {
	const principal: Principal = { accountId: "acct-ask-later", workspaceId: "acct-ask-later", client: "web" };
	await grant(principal.accountId, 1_000);
	const models = fakeModels([
		{ toolCall: { name: "browser_navigate", args: { url: "https://news.example/" } } },
		{ toolCall: { name: "browser_snapshot", args: {} } },
		{ text: "Asked." },
		{ text: "[]" },
		{ toolCall: { name: "browser_navigate", args: { url: "https://news.example/" } } },
		{ toolCall: { name: "browser_snapshot", args: {} } },
		{ text: "Asked again." },
		{ text: "[]" },
	]);
	setModelsFactory(() => models);
	const bot = env.BOT.get(env.BOT.idFromName("ask-later-bot"));
	await bot.claim(principal, { provider: "fake", modelId: "fake-model" });
	await bot.updateSettings(principal, { computerAccess: true, approvals: "never" });
	await bot.submit(principal, "Read the news site", "r-ask-later-1");
	// The card is the message: the words the model added beside it are dropped.
	expect(await lastAnswer("ask-later-bot")).toBe("");
	const [first] = await bot.pendingApprovals(principal);
	// The first card was asked for an hour ago.
	await runInDurableObject(bot, async (_instance, state) => {
		state.storage.sql.exec("UPDATE approvals SET expires_at = expires_at - ? WHERE id = ?", 60 * 60_000, first!.id);
	});
	await bot.submit(principal, "Read it again", "r-ask-later-2");
	let pending = await bot.pendingApprovals(principal);
	for (let i = 0; i < 200 && (pending[0] === undefined || pending[0].id === first!.id); i++) {
		await new Promise((resolve) => setTimeout(resolve, 20));
		pending = await bot.pendingApprovals(principal);
	}
	expect(pending.map((approval) => approval.action.tool)).toEqual(["computer.use"]);
	expect(pending[0]!.id).not.toBe(first!.id);
}, 20_000);

const user = (account: string) => env.USER.get(env.USER.idFromName(account));
const grant = (account: string, cents: number) => user(account).grantCredits(cents, `grant-${crypto.randomUUID()}`);
const balance = (account: string) => user(account).balance();

async function acquire(account: string, botId: string): Promise<string> {
	const result = await computer(account).acquire(botId, "run");
	if (!("leaseId" in result)) throw new Error(`refused: ${result.refused}`);
	return result.leaseId;
}

const rfb = (text: string) => new TextEncoder().encode(text);

function ask(transport: Transport, command: Record<string, string>): Promise<unknown> {
	return new Promise((resolve) => {
		transport.onFrame((frame) => resolve(JSON.parse(new TextDecoder().decode(frame))));
		transport.send(new TextEncoder().encode(JSON.stringify(command)));
	});
}

async function lastAnswer(botId: string): Promise<string> {
	const deadline = Date.now() + 4_000;
	for (;;) {
		const text = await runInDurableObject(env.BOT.get(env.BOT.idFromName(botId)), async (instance) => {
			const root = await (instance as unknown as BotObject).memory.conversation();
			const entry = (await root.entries({}, 10, undefined, undefined as never)).items.find(
				(item) => item.kind === "knightcode.assistant",
			);
			const message = entry?.model?.[0] as { content?: { type: string; text?: string }[]; stopReason?: string } | undefined;
			// A turn that ended in silence (right after a card, whose words are dropped) answers "".
			return message?.content?.find((block) => block.type === "text")?.text ?? (message?.stopReason === "stop" ? "" : undefined);
		});
		if (text !== undefined) return text;
		if (Date.now() > deadline) throw new Error("no answer");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

it("review 3.16: two bots waking a sleeping computer together start it once, with one reservation", async () => {
	const account = "acct-together";
	await grant(account, 100);
	const [first, second] = await Promise.all([acquire(account, "b1"), acquire(account, "b2")]);
	expect(first).not.toBe(second);
	expect(fakeComputers.get(account)!.running).toBe(true);
	expect((await balance(account)).reserved).toBe(unitCost("computer"));
});

it("review 3.17: an open command channel keeps the bot's hold past the lease time, and the computer sleeps once it closes", async () => {
	const account = "acct-long-command";
	await grant(account, 1_000);
	await acquire(account, "b-long");
	const transport = await runInDurableObject(computer(account), (instance: ComputerObject) => instance.openTransport("b-long"));
	// Twenty minutes of one long command, with no other sign of life.
	for (let minute = 0; minute < 20; minute += 5) {
		now += 5 * MINUTE;
		await runDurableObjectAlarm(computer(account));
	}
	expect(fakeComputers.get(account)!.running).toBe(true);
	await runInDurableObject(computer(account), () => transport.close());
	for (let minute = 0; minute < 30; minute += 5) {
		now += 5 * MINUTE;
		await runDurableObjectAlarm(computer(account));
	}
	expect(fakeComputers.get(account)!.running).toBe(false);
});

it("review 3.19: a maintenance job a lost instance left part-way is finished by the alarm, not left stuck", async () => {
	const account = "acct-maintenance";
	await grant(account, 1_000);
	// What a deploy mid-job leaves behind: the job stored, the computer in maintenance, its watchdog alarm set.
	await runInDurableObject(computer(account), async (_instance: ComputerObject, state) => {
		state.storage.sql.exec("INSERT OR REPLACE INTO computer_meta (key, value) VALUES ('state', 'maintenance'), ('maintenance_job', ?)", JSON.stringify({ kind: "stop", running: false }));
		await state.storage.setAlarm(Date.now() + 60_000);
	});
	expect(await computer(account).acquire("b1", "run")).toEqual({ refused: "maintenance" });
	await runDurableObjectAlarm(computer(account));
	for (let i = 0; i < 100 && (await computer(account).status()).state === "maintenance"; i++) await new Promise((resolve) => setTimeout(resolve, 20));
	expect((await computer(account).status()).state).toBe("stopped");
	expect(await computer(account).acquire("b1", "run")).toMatchObject({ leaseId: expect.any(String) });
});

it("a heartbeat leaves a stored maintenance job's watchdog where it is, so an open screen cannot postpone it forever", async () => {
	const account = "acct-watchdog";
	await grant(account, 1_000);
	const lease = await acquire(account, "b1");
	const due = Date.now() + 60_000;
	await runInDurableObject(computer(account), async (_instance: ComputerObject, state) => {
		state.storage.sql.exec("INSERT OR REPLACE INTO computer_meta (key, value) VALUES ('maintenance_job', ?)", JSON.stringify({ kind: "update", running: true }));
		await state.storage.setAlarm(due);
	});
	await computer(account).heartbeat(lease);
	expect(await runInDurableObject(computer(account), (_instance: ComputerObject, state) => state.storage.getAlarm())).toBe(due);
});

it("a running job reports its step, and no step before the first", async () => {
	const account = "acct-job-step";
	await grant(account, 1_000);
	const set = (sql: string, ...args: string[]) =>
		runInDurableObject(computer(account), (_i: ComputerObject, state) => void state.storage.sql.exec(sql, ...args));
	await set("INSERT OR REPLACE INTO computer_meta (key, value) VALUES ('maintenance_job', ?)", JSON.stringify({ kind: "update", running: false }));
	expect((await computer(account).clientState()).job).toEqual({ action: "update" });
	await set("INSERT OR REPLACE INTO computer_meta (key, value) VALUES ('step', ?)", "Rebuilding on the current image");
	expect((await computer(account).clientState()).job).toEqual({ action: "update", step: "Rebuilding on the current image" });
});

it("a maintenance job rerun after its save rebuilds without saving again, so a fresh machine never replaces the save", async () => {
	const account = "acct-rerun-saved";
	await grant(account, 1_000);
	await acquire(account, "b1");
	const fake = fakeComputers.get(account)!;
	fake.calls.length = 0;
	// What an instance lost after the save leaves behind: the job stored as saved, its watchdog alarm set.
	await runInDurableObject(computer(account), async (_instance: ComputerObject, state) => {
		state.storage.sql.exec(
			"INSERT OR REPLACE INTO computer_meta (key, value) VALUES ('state', 'maintenance'), ('maintenance_job', ?)",
			JSON.stringify({ kind: "update", running: true, saved: true }),
		);
		await state.storage.setAlarm(Date.now() + 60_000);
	});
	await runDurableObjectAlarm(computer(account));
	expect(fake.calls).toContain(`destroy:${account}`);
	expect(fake.calls).not.toContain(`export:${account}`);
	expect((await computer(account).status()).state).toBe("running");
});

it("Update rebuilds the computer once on the current image and puts the saved workspace back", async () => {
	const account = "acct-update";
	await grant(account, 1_000);
	await acquire(account, "b1");
	const fake = fakeComputers.get(account)!;
	fake.calls.length = 0;
	await computer(account).startMaintenance("update");
	for (let i = 0; i < 200 && (await computer(account).status()).state !== "running"; i++) await new Promise((resolve) => setTimeout(resolve, 20));
	const rebuilt = fake.calls.slice(fake.calls.indexOf(`destroy:${account}`));
	// One new machine, filled from the save; not the old machine's snapshot, nor a second machine.
	expect(rebuilt.filter((call) => call.startsWith("provision")).length).toBe(1);
	expect(rebuilt).toContain(`import:${account}`);
	expect(rebuilt.some((call) => call.startsWith("restore-snapshot"))).toBe(false);
	expect((await computer(account).status()).state).toBe("running");
});

// ─── Awake only while used ──────────────────────────────────────────────────

it("every alarm while awake moves the provider's own deadline", async () => {
	const account = "acct-keep-alive";
	await grant(account, 1_000);
	await acquire(account, "b1");
	const fake = fakeComputers.get(account)!;
	fake.calls.length = 0;
	now += 5 * MINUTE;
	await runDurableObjectAlarm(computer(account));
	expect(fake.calls).toContain(`keep-alive:${account}`);
});

it("a computer its provider stopped on its own is caught up at the next alarm, and the bot's next use wakes it", async () => {
	const account = "acct-provider-paused";
	await grant(account, 1_000);
	const lease = await acquire(account, "b1");
	const fake = fakeComputers.get(account)!;
	// E2B paused the sandbox at its deadline (or at its plan's lifetime) while a run still held it.
	fake.running = false;
	now += 5 * MINUTE;
	await runDurableObjectAlarm(computer(account));
	expect(await computer(account).status()).toMatchObject({ state: "stopped", leases: 0 });
	expect((await balance(account)).reserved).toBe(0);
	// The bot's next step finds its hold gone and takes the computer again, which wakes it.
	expect(await computer(account).heartbeat(lease)).toBe(false);
	await acquire(account, "b1");
	expect(fake.running).toBe(true);
	expect(await computer(account).status()).toMatchObject({ state: "running", leases: 1 });
});

it("a refresh that fails leaves the computer awake, and the next alarm tries again", async () => {
	const account = "acct-keep-alive-fails";
	await grant(account, 1_000);
	await acquire(account, "b1");
	const fake = fakeComputers.get(account)!;
	const keepAlive = fake.keepAlive;
	fake.keepAlive = async () => {
		throw new Error("E2B is unavailable");
	};
	try {
		now += 5 * MINUTE;
		await runDurableObjectAlarm(computer(account));
		expect(await computer(account).status()).toMatchObject({ state: "running", leases: 1 });
		expect(await runInDurableObject(computer(account), (_instance: ComputerObject, state) => state.storage.getAlarm())).not.toBeNull();
	} finally {
		fake.keepAlive = keepAlive;
	}
});

it("a screen out of sight stops holding the computer, which sleeps ten idle minutes later and closes the screen", async () => {
	const account = "acct-screen-hidden";
	await grant(account, 1_000);
	const screen = await openScreen(account, "b1", "view");
	expect((await computer(account).status()).leases).toBe(1);
	screen.socket.send("hidden");
	await until(async () => (await computer(account).status()).leases === 0);
	expect(screen.closed()).toBe(false);
	now += 10 * MINUTE;
	await runDurableObjectAlarm(computer(account));
	expect(fakeComputers.get(account)!.running).toBe(false);
	// A screen left open on an asleep computer could otherwise wake it the next time its tab is shown.
	await until(async () => screen.closed());
});

it("a screen back in view holds the computer again, and keeps it awake while it stays in view", async () => {
	const account = "acct-screen-shown";
	await grant(account, 1_000);
	const screen = await openScreen(account, "b1", "view");
	screen.socket.send("hidden");
	await until(async () => (await computer(account).status()).leases === 0);
	screen.socket.send("visible");
	await until(async () => (await computer(account).status()).leases === 1);
	for (let minute = 0; minute < 30; minute += 5) {
		now += 5 * MINUTE;
		await runDurableObjectAlarm(computer(account));
	}
	expect(fakeComputers.get(account)!.running).toBe(true);
	screen.socket.close();
});

it("the owner in control keeps the computer while the tab is hidden, until the hold's time runs out", async () => {
	const account = "acct-control-hidden";
	await grant(account, 1_000);
	const screen = await openScreen(account, "b1", "control");
	screen.socket.send("hidden");
	// Nothing to observe yet (the hold stays); give the report time to arrive before the alarms below.
	await new Promise((resolve) => setTimeout(resolve, 100));
	expect((await computer(account).status()).leases).toBe(1);
	for (let minute = 0; minute < 10; minute += 5) {
		now += 5 * MINUTE;
		await runDurableObjectAlarm(computer(account));
	}
	expect(fakeComputers.get(account)!.running).toBe(true);
	// Fifteen minutes on, the hold lapses unrenewed, and nothing has used the computer since.
	now += 5 * MINUTE;
	await runDurableObjectAlarm(computer(account));
	expect(fakeComputers.get(account)!.running).toBe(false);
});

it("Stop closes open screens, so one shown again cannot wake the computer the owner stopped", async () => {
	const account = "acct-stop-screens";
	await grant(account, 1_000);
	const screen = await openScreen(account, "b1", "view");
	await computer(account).startMaintenance("stop");
	await until(async () => (await computer(account).status()).state === "stopped");
	await until(async () => screen.closed());
	expect(await computer(account).clientState()).toMatchObject({ status: "off" });
});

it("after two hours awake, a screen in view no longer keeps the computer up", async () => {
	const account = "acct-uptime-viewer";
	await grant(account, 1_000);
	await openScreen(account, "b1", "view");
	for (let minute = 5; minute < 120; minute += 5) {
		now += 5 * MINUTE;
		await runDurableObjectAlarm(computer(account));
	}
	expect(fakeComputers.get(account)!.running).toBe(true);
	now += 5 * MINUTE;
	await runDurableObjectAlarm(computer(account));
	expect(fakeComputers.get(account)!.running).toBe(false);
	expect(await computer(account).status()).toMatchObject({ state: "stopped", stoppedReason: "uptime", leases: 0 });
});

it("a bot at work keeps the computer past two hours; once it finishes, the computer sleeps at the next alarm", async () => {
	const account = "acct-uptime-run";
	await grant(account, 1_000);
	const lease = await acquire(account, "b1");
	for (let minute = 5; minute <= 125; minute += 5) {
		now += 5 * MINUTE;
		await computer(account).heartbeat(lease);
		await runDurableObjectAlarm(computer(account));
	}
	expect(fakeComputers.get(account)!.running).toBe(true);
	await computer(account).release(lease);
	now += 5 * MINUTE;
	await runDurableObjectAlarm(computer(account));
	expect(await computer(account).status()).toMatchObject({ state: "stopped", stoppedReason: "uptime" });
});

it("the owner in control keeps the computer past two hours", async () => {
	const account = "acct-uptime-control";
	await grant(account, 1_000);
	await openScreen(account, "b1", "control");
	for (let minute = 5; minute <= 125; minute += 5) {
		now += 5 * MINUTE;
		await runDurableObjectAlarm(computer(account));
	}
	expect(fakeComputers.get(account)!.running).toBe(true);
});

it("a computer woken again after its two hours ran out gets two new hours", async () => {
	const account = "acct-uptime-again";
	await grant(account, 1_000);
	await openScreen(account, "b1", "view");
	for (let minute = 5; minute <= 120; minute += 5) {
		now += 5 * MINUTE;
		await runDurableObjectAlarm(computer(account));
	}
	expect(await computer(account).status()).toMatchObject({ state: "stopped", stoppedReason: "uptime" });
	await openScreen(account, "b1", "view");
	for (let minute = 5; minute <= 60; minute += 5) {
		now += 5 * MINUTE;
		await runDurableObjectAlarm(computer(account));
	}
	expect(fakeComputers.get(account)!.running).toBe(true);
});

/** A screen connection as the viewer page opens one (the page itself reports its visibility on it). */
async function openScreen(account: string, botId: string, mode: "view" | "control") {
	const principal: Principal = { accountId: account, workspaceId: account, client: "web" };
	const { url } = await computer(account).screenUrl(principal, botId, mode);
	const response = await SELF.fetch(url, { headers: { upgrade: "websocket" } });
	const socket = response.webSocket;
	if (!socket) throw new Error(`the screen did not open (${response.status})`);
	socket.accept();
	let closed = false;
	socket.addEventListener("close", () => void (closed = true));
	return { socket, closed: () => closed };
}

async function until(check: () => Promise<boolean>): Promise<void> {
	const deadline = Date.now() + 4_000;
	while (!(await check())) {
		if (Date.now() > deadline) throw new Error("timed out waiting");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}
