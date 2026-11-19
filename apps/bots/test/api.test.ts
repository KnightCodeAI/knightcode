// apps/bots/test/api.test.ts: the contract's routes and the UI's one socket, end to end through the Worker.
import { createApiClient, decodeFrame, encodeFrame, type ServerFrame } from "@knightcode/bots-protocol";
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { AuthInteraction } from "@knightcode/ai";
import { defaultModelPerProvider } from "@knightcode/ai/default-models";
import { createAccount } from "../src/auth/accounts.ts";
import { issueSession, SESSION_COOKIE } from "../src/auth/session.ts";
import type { BotObject } from "../src/bot/bot-object.ts";
import { setModelsFactory } from "../src/bot/models.ts";
import { PageStore } from "../src/pages/pages.ts";
import { byteStream } from "../src/user/files.ts";
import { SignIns } from "../src/user/sign-in.ts";
import { fakeModels } from "./fake-model.ts";

const ORIGIN = "https://bots.knightcode.dev";
let cookie = "";
let accountId = "";
beforeAll(async () => {
	const account = await createAccount(env.DB, { email: `${crypto.randomUUID()}@example.com`, name: "Ada" });
	accountId = account.accountId;
	cookie = `${SESSION_COOKIE}=${await issueSession(env, account.accountId)}`;
});
afterEach(() => setModelsFactory(undefined));

const clientFor = (session: string) =>
	createApiClient((input, init) => SELF.fetch(input as string, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), cookie: session, origin: ORIGIN } }), ORIGIN);
const api = () => clientFor(cookie);

it("gives a fresh account the connected provider's default model, and never guesses without one", async () => {
	const account = await createAccount(env.DB, { email: `${crypto.randomUUID()}@example.com`, name: "Grace" });
	const client = clientFor(`${SESSION_COOKIE}=${await issueSession(env, account.accountId)}`);
	await expect(client.createBot({ name: "Scout" })).rejects.toThrow(/model_required|choose a model/);
	await client.connectProvider({ provider: "openrouter", apiKey: "test-key" });
	const openrouter = { provider: "openrouter", modelId: defaultModelPerProvider.openrouter! };
	expect((await client.listModels({})).models).toContainEqual(expect.objectContaining(openrouter));
	expect((await client.getAccount({})).defaultModel).toEqual(openrouter);
	// A default the account already has stays.
	await client.connectProvider({ provider: "deepseek", apiKey: "test-key" });
	expect((await client.getAccount({})).defaultModel).toEqual(openrouter);
	expect((await client.createBot({ name: "Scout" })).model).toEqual(openrouter);
});

it("refuses a second bot with a name the account already uses, and numbers copies", async () => {
	const account = await createAccount(env.DB, { email: `${crypto.randomUUID()}@example.com`, name: "Lin" });
	const client = clientFor(`${SESSION_COOKIE}=${await issueSession(env, account.accountId)}`);
	await client.connectProvider({ provider: "openrouter", apiKey: "test-key" });
	const scout = await client.createBot({ name: "Scout" });
	await expect(client.createBot({ name: " scout " })).rejects.toThrow(/already have a bot called scout/);
	const other = await client.createBot({ name: "Ranger" });
	await expect(client.updateBot({ botId: other.id, name: "SCOUT" })).rejects.toThrow(/already have a bot called SCOUT/);
	// Its own name, in another case, is fine.
	expect((await client.updateBot({ botId: scout.id, name: "scout" })).name).toBe("scout");
	expect((await client.duplicateBot({ botId: scout.id })).name).toBe("scout copy");
	expect((await client.duplicateBot({ botId: scout.id })).name).toBe("scout copy 2");
});

it("gives a renamed bot its new name's address, and its old address keeps delivering", async () => {
	const account = await createAccount(env.DB, { email: `${crypto.randomUUID()}@example.com`, name: "Lin" });
	const client = clientFor(`${SESSION_COOKIE}=${await issueSession(env, account.accountId)}`);
	await client.connectProvider({ provider: "openrouter", apiKey: "test-key" });
	const handle = `lin${crypto.randomUUID().slice(0, 8)}`;
	expect((await client.claimHandle({ handle })).result).toBe("ok");
	const bot = await client.createBot({ name: "Pixel" });
	expect(bot.email).toBe(`pixel.${handle}@bots.knightcode.dev`);
	expect((await client.updateBot({ botId: bot.id, name: "Pixie" })).email).toBe(`pixie.${handle}@bots.knightcode.dev`);
	const route = (address: string) => env.DB.prepare("SELECT bot_id FROM bot_addresses WHERE address = ?").bind(address).first<{ bot_id: string }>();
	expect((await route(`pixel.${handle}@bots.knightcode.dev`))?.bot_id).toBe(bot.id);
	// A name whose address cannot be had keeps the current one.
	expect((await client.updateBot({ botId: bot.id, name: "Admin" })).email).toBe(`pixie.${handle}@bots.knightcode.dev`);
});

it("takes an API key from every provider that accepts one, and offers each sign-in", async () => {
	const client = api();
	const row = async (id: string) => (await client.listProviders({})).providers.find((provider) => provider.provider === id);
	// OpenRouter offers both a key and a sign-in.
	expect(await row("openrouter")).toMatchObject({ kind: "api_key", status: "available", signIn: true });
	expect(await row("openai-codex")).toMatchObject({ kind: "oauth", status: "available", signIn: true });
	await client.connectProvider({ provider: "openrouter", apiKey: "test-key" });
	expect(await row("openrouter")).toMatchObject({ status: "connected" });
	await client.disconnectProvider({ provider: "openrouter" });
});

it("can use a stored sign-in: the flows are bundled into the Worker", async () => {
	const client = api();
	const { token } = await client.beginEnrollment({ provider: "anthropic" });
	const credential = { type: "oauth", access: "access", refresh: "refresh", expires: 4_102_444_800_000 };
	await client.completeEnrollment({ provider: "anthropic", token, credential });
	expect(await env.USER.get(env.USER.idFromName(accountId)).resolveAuth("anthropic")).toBe(true);
	await client.disconnectProvider({ provider: "anthropic" });
});

it("runs a website sign-in to the end, with a code pasted back", async () => {
	const signIns = new SignIns();
	const login = async (interaction: AuthInteraction) => {
		const method = await interaction.prompt({ type: "select", message: "How?", options: [{ id: "browser", label: "Browser login" }, { id: "copy", label: "Copy code login" }] });
		expect(method).toBe("copy");
		interaction.notify({ type: "auth_url", url: "https://example.com/authorize" });
		expect(await interaction.prompt({ type: "manual_code", message: "Paste it" })).toBe("the-code");
	};
	expect(await signIns.begin("anthropic", login)).toMatchObject({ status: "waiting", url: "https://example.com/authorize" });
	await vi.waitFor(() => expect(signIns.read("anthropic").needsCode).toBe(true));
	signIns.answer("anthropic", "the-code");
	await vi.waitFor(() => expect(signIns.read("anthropic").status).toBe("connected"));
	const device = (interaction: AuthInteraction) =>
		new Promise((_, reject) => {
			interaction.notify({ type: "device_code", userCode: "AB-CD", verificationUri: "http://not-https.example" });
			interaction.notify({ type: "device_code", userCode: "AB-CD", verificationUri: "https://example.com/device" });
			interaction.signal?.addEventListener("abort", () => reject(interaction.signal?.reason));
		});
	expect(await signIns.begin("xai", device)).toMatchObject({ url: "https://example.com/device", code: "AB-CD" });
	signIns.cancel("xai");
	expect(signIns.read("xai")).toEqual({ status: "idle" });
	await expect(api().beginSignIn({ provider: "openrouter" })).rejects.toThrow(/sign_in_on_desktop|desktop app/);
});

it("keeps what a provider needs beside its key, and refuses anything else", async () => {
	const client = api();
	const provider = "cloudflare-workers-ai";
	const models = async () => (await client.listModels({})).models.filter((model) => model.provider === provider).length;
	await expect(client.connectProvider({ provider, apiKey: "test-key" })).rejects.toThrow(/invalid_field|Account ID is required/);
	await expect(client.connectProvider({ provider, apiKey: "test-key", env: { CLOUDFLARE_ACCOUNT_ID: "a/../b" } })).rejects.toThrow(/invalid_field|not valid/);
	await expect(client.connectProvider({ provider, apiKey: "test-key", env: { CLOUDFLARE_ACCOUNT_ID: "abc", PATH: "x" } })).rejects.toThrow(/invalid_field|no setting/);
	await expect(client.connectProvider({ provider: "azure", apiKey: "test-key", env: { AZURE_OPENAI_BASE_URL: "http://internal" } })).rejects.toThrow(/invalid_field|not valid/);
	await client.connectProvider({ provider, apiKey: "test-key", env: { CLOUDFLARE_ACCOUNT_ID: "abc" } });
	expect(await models()).toBeGreaterThan(0);
	await client.disconnectProvider({ provider });
});

it("gives a new bot a connected provider's default when the account has none, newest provider first", async () => {
	const account = await createAccount(env.DB, { email: `${crypto.randomUUID()}@example.com`, name: "Linus" });
	const client = clientFor(`${SESSION_COOKIE}=${await issueSession(env, account.accountId)}`);
	const user = env.USER.get(env.USER.idFromName(account.accountId));
	// Stored straight in the vault, as an account connected before defaults existed would have it.
	const store = (provider: string) =>
		runInDurableObject(user, (instance) => instance.credentials().modify(provider, async () => ({ type: "api_key", key: "test-key" }))).then(
			() => new Promise((resolve) => setTimeout(resolve, 5)),
		);
	await store("not-a-listed-provider");
	await expect(client.createBot({ name: "Scout" })).rejects.toThrow(/model_required|choose a model/);
	await store("deepseek");
	await store("openrouter");
	const openrouter = { provider: "openrouter", modelId: defaultModelPerProvider.openrouter! };
	expect((await client.createBot({ name: "Scout" })).model).toEqual(openrouter);
	expect((await client.getAccount({})).defaultModel).toEqual(openrouter);
});

it("creates a bot through the API and lists it with the account's sidebar", async () => {
	const client = api();
	await client.updateAccount({ defaultModel: { provider: "fake", modelId: "fake-model" } });
	const bot = await client.createBot({ name: "Scout", purpose: "Finds things" });
	expect(bot).toMatchObject({ name: "Scout", purpose: "Finds things", model: { provider: "fake", modelId: "fake-model" }, main: true, archived: false });
	await client.updateBot({ botId: bot.id, pinned: true, instructions: "Be brief." });
	const { bots } = await client.listBots({});
	expect(bots.find((candidate) => candidate.id === bot.id)).toMatchObject({ pinned: true, instructions: "Be brief.", instructionsVersion: 2 });
	expect((await client.listInstructionVersions({ botId: bot.id })).versions.map((version) => version.text)).toEqual(["", "Be brief."]);
	// A bot made from a template starts with the template's instructions as version 1, not an empty one to restore.
	const fromTemplate = await client.createBot({ name: "Triager", templateId: "issue-triager" });
	await client.updateBot({ botId: fromTemplate.id, instructions: "Changed." });
	const versions = (await client.listInstructionVersions({ botId: fromTemplate.id })).versions;
	expect(versions.map((version) => version.text)).toEqual([fromTemplate.instructions, "Changed."]);
	expect(fromTemplate.instructions).not.toBe("");
	await client.archiveBot({ botId: bot.id });
	expect((await client.listBots({ archived: true })).bots.map((candidate) => candidate.id)).toContain(bot.id);
});

it("streams a reply over the UI's one socket, through the account's hub", async () => {
	const models = fakeModels([{ text: "Hello from Scout." }]);
	setModelsFactory(() => models);
	const client = api();
	await client.updateAccount({ defaultModel: { provider: "fake", modelId: "fake-model" } });
	const bot = await client.createBot({ name: "Echo" });
	const { ticket } = await client.issueTicket({ scope: "socket" });
	const response = await SELF.fetch(`${ORIGIN}/api/socket`, { headers: { upgrade: "websocket", cookie } });
	const socket = response.webSocket!;
	socket.accept();
	const frames: ServerFrame[] = [];
	socket.addEventListener("message", (event) => frames.push(decodeFrame(String(event.data)) as ServerFrame));
	socket.send(encodeFrame({ type: "auth", ticket }));
	socket.send(encodeFrame({ type: "subscribe", botId: bot.id }));
	socket.send(encodeFrame({ type: "submit", botId: bot.id, text: "Say hello", requestId: "r1" }));
	const deadline = Date.now() + 10_000;
	const texts = async () => {
		const history = await client.getHistory({ botId: bot.id });
		return history.entries.flatMap((entry) => (entry.kind === "message" ? [entry.text] : []));
	};
	while (!(await texts()).includes("Hello from Scout.") && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
	expect(await texts()).toEqual(["Say hello", "Hello from Scout."]);
	expect(frames.some((frame) => frame.type === "ready")).toBe(true);
	expect(frames.some((frame) => (frame.type === "view" || frame.type === "ops") && "botId" in frame && frame.botId === bot.id)).toBe(true);
	socket.close();
});

it("tells the owner's apps where the bot's pointer went, and keeps that out of what the bot reads", async () => {
	const client = api();
	const { ticket } = await client.issueTicket({ scope: "socket" });
	const socket = (await SELF.fetch(`${ORIGIN}/api/socket`, { headers: { upgrade: "websocket", cookie } })).webSocket!;
	socket.accept();
	const frames: ServerFrame[] = [];
	socket.addEventListener("message", (event) => frames.push(decodeFrame(String(event.data)) as ServerFrame));
	socket.send(encodeFrame({ type: "auth", ticket }));
	const deadline = Date.now() + 5_000;
	while (!frames.some((frame) => frame.type === "ready") && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
	await env.USER.get(env.USER.idFromName(accountId)).grantCredits(1_000, `grant-${crypto.randomUUID()}`);
	const computer = env.COMPUTER.get(env.COMPUTER.idFromName(accountId));
	expect(await computer.acquire("b-pointer", "run")).toHaveProperty("leaseId");
	const result = await computer.browser("b-pointer", { action: "act", ref: "320", do: "click" });
	expect(result).not.toHaveProperty("pointer");
	const cursor = () => frames.find((frame) => frame.type === "event" && frame.event.kind === "cursor");
	while (!cursor() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
	expect(cursor()).toMatchObject({ event: { kind: "cursor", botId: "b-pointer", x: 320, y: 100, click: true } });
	socket.close();
});

it("pins and deletes a page, and pins a file, as the Library's menu does", async () => {
	const client = api();
	const user = env.USER.get(env.USER.idFromName(accountId));
	const pageId = await runInDurableObject(user, (_instance, state) => new PageStore(state.storage.sql).create("b1", "Weekly report", [{ type: "text", id: "t1", text: "Hi" }], "b1").id);
	await client.setPageShare({ id: pageId, access: "link" });
	await client.pinPage({ id: pageId, pinned: true });
	// Pinning is not an edit: the version stays.
	expect(await client.getPage({ id: pageId })).toMatchObject({ pinned: true, version: 1 });
	await client.deletePage({ id: pageId });
	await expect(client.getPage({ id: pageId })).rejects.toThrow();
	expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM shared_pages WHERE page_id = ?").bind(pageId).first("n")).toBe(0);
	await expect(client.deletePage({ id: pageId })).rejects.toThrow();

	const file = await client.uploadFile({ name: "Wikipedia’s History section.png", mime: "image/png", kind: "bot-output", data: btoa("png") });
	expect((await client.pinFile({ id: file.id, pinned: true })).pinned).toBe(true);
	expect((await client.listFiles({ kind: "bot-output" })).files.find((f) => f.id === file.id)?.pinned).toBe(true);
	expect((await client.pinFile({ id: file.id, pinned: false })).pinned).toBeUndefined();
	// A caption's curly quote survives into the download name.
	const content = await SELF.fetch(`${ORIGIN}/api/files/${file.id}/content`, { headers: { cookie } });
	expect(content.headers.get("content-disposition")).toBe(
		`attachment; filename="Wikipedia_s History section.png"; filename*=UTF-8''Wikipedia%E2%80%99s%20History%20section.png`,
	);
});

it("stores and serves a file larger than an RPC value may be (a whole-account export)", async () => {
	const account = await createAccount(env.DB, { email: `${crypto.randomUUID()}@example.com`, name: "Big" });
	const cookie = `${SESSION_COOKIE}=${await issueSession(env, account.accountId)}`;
	const user = env.USER.get(env.USER.idFromName(account.accountId));
	const size = 33 * 1024 * 1024;
	const bytes = new Uint8Array(size).fill(97);
	const file = await user.putFile({ name: "big.json", kind: "bot-output", mime: "application/json" }, byteStream(bytes));
	expect(file.size).toBe(size);
	const content = await SELF.fetch(`${ORIGIN}/api/files/${file.id}/content`, { headers: { cookie } });
	expect(content.status).toBe(200);
	expect((await content.arrayBuffer()).byteLength).toBe(size);
});

it("takes and releases control of a bot's screen", async () => {
	const client = api();
	await client.updateAccount({ defaultModel: { provider: "fake", modelId: "fake-model" } });
	const bot = await client.createBot({ name: "Screen" });
	const taken = await client.setControl({ botId: bot.id, take: true });
	expect(taken.screens).toContainEqual({ botId: bot.id, controller: "user" });
	const released = await client.setControl({ botId: bot.id, take: false });
	expect(released.screens).toContainEqual({ botId: bot.id, controller: "bot" });
	expect(await client.getComputer({})).toMatchObject({ status: expect.any(String), hoursIncluded: expect.any(Number) });
});

it("signs the desktop app in through the browser, and lets its renderer call the API with a short-lived ticket", async () => {
	const state = "desktop-state-0123456789";
	const handoff = await SELF.fetch(`${ORIGIN}/auth/desktop?state=${state}`, { headers: { cookie }, redirect: "manual" });
	expect(handoff.status).toBe(302);
	const link = new URL(handoff.headers.get("location")!);
	expect(link.protocol).toBe("knightcode:");
	const code = link.searchParams.get("code")!;
	const exchange = (body: unknown) => SELF.fetch(`${ORIGIN}/auth/desktop/exchange`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
	expect((await exchange({ code, state: "another-state-0123456789" })).status).toBe(401);
	// The wrong state spent the code: only a fresh one works, and only once.
	const again = new URL((await SELF.fetch(`${ORIGIN}/auth/desktop?state=${state}`, { headers: { cookie }, redirect: "manual" })).headers.get("location")!).searchParams.get("code")!;
	const signedIn = (await (await exchange({ code: again, state })).json()) as { token: string; accountId: string };
	expect(signedIn.token).toBeTruthy();
	expect((await exchange({ code: again, state })).status).toBe(401);

	// The main process trades its session for an API ticket; the renderer calls the API with it from its own origin.
	const ticketResponse = await SELF.fetch(`${ORIGIN}/api/tickets`, { method: "POST", headers: { authorization: `Bearer ${signedIn.token}`, "content-type": "application/json" }, body: JSON.stringify({ scope: "api" }) });
	const { ticket } = (await ticketResponse.json()) as { ticket: string };
	const preflight = await SELF.fetch(`${ORIGIN}/api/account`, { method: "OPTIONS", headers: { origin: "app://desktop", "access-control-request-method": "PATCH" } });
	expect(preflight.status).toBe(204);
	expect(preflight.headers.get("access-control-allow-headers")).toContain("authorization");
	const account = await SELF.fetch(`${ORIGIN}/api/account`, { headers: { origin: "app://desktop", authorization: `Ticket ${ticket}` } });
	expect(account.status).toBe(200);
	expect(account.headers.get("access-control-allow-origin")).toBe("app://desktop");
	expect(((await account.json()) as { id: string }).id).toBe(signedIn.accountId);
	// A socket ticket is not an API ticket.
	const { ticket: socketTicket } = (await (await SELF.fetch(`${ORIGIN}/api/tickets`, { method: "POST", headers: { authorization: `Bearer ${signedIn.token}`, "content-type": "application/json" }, body: JSON.stringify({ scope: "socket" }) })).json()) as { ticket: string };
	expect((await SELF.fetch(`${ORIGIN}/api/account`, { headers: { authorization: `Ticket ${socketTicket}` } })).status).toBe(401);
	// Another site gets no CORS.
	expect((await SELF.fetch(`${ORIGIN}/api/account`, { headers: { origin: "https://evil.example", authorization: `Ticket ${ticket}` } })).headers.get("access-control-allow-origin")).toBeNull();
});

it("makes a bot from the Chief of Staff template a manager, with the management tools; other bots are not", async () => {
	const client = api();
	await client.updateAccount({ defaultModel: { provider: "fake", modelId: "fake-model" } });
	const chief = await client.createBot({ name: "Chief", templateId: "chief-of-staff" });
	const plain = await client.createBot({ name: "Plain" });
	const manager = (id: string) =>
		runInDurableObject(env.BOT.get(env.BOT.idFromName(id)), (instance) => (instance as unknown as BotObject).managerFlag());
	expect(await manager(chief.id)).toBe(true);
	expect(await manager(plain.id)).toBe(false);
	// The client sees it (the avatar's star), from the create reply on.
	expect(chief.manager).toBe(true);
	expect((await client.getBot({ botId: chief.id })).manager).toBe(true);
	expect(plain.manager).toBeUndefined();
	// The client cannot make a bot a manager by editing it.
	await client.updateBot({ botId: plain.id, ...({ manager: true } as object) });
	expect(await manager(plain.id)).toBe(false);
});

it("keeps the account's favorite models, deduped, and reads a profile saved before favorites existed as none", async () => {
	const client = api();
	// A profile document written without the field, as every account made before favorites has.
	await client.updateAccount({ timeZone: "Asia/Kolkata" });
	expect((await client.getAccount({})).favoriteModels).toEqual([]);
	const fake = { provider: "fake", modelId: "fake-model" };
	const other = { provider: "other", modelId: "fake-model" };
	const saved = await client.updateAccount({ favoriteModels: [fake, other, { ...fake }] });
	expect(saved.favoriteModels).toEqual([fake, other]);
	expect((await client.getAccount({})).favoriteModels).toEqual([fake, other]);
	// Other changes leave them alone; an empty list clears them.
	await client.updateAccount({ timeZone: "UTC" });
	expect((await client.getAccount({})).favoriteModels).toEqual([fake, other]);
	expect((await client.updateAccount({ favoriteModels: [] })).favoriteModels).toEqual([]);
});

it("refuses an oversized favorites list", async () => {
	const client = api();
	const many = Array.from({ length: 101 }, (_, i) => ({ provider: "fake", modelId: `m${i}` }));
	await expect(client.updateAccount({ favoriteModels: many })).rejects.toThrow();
});

it("names each model's provider and marks sign-ins, so pickers can group and badge them", async () => {
	const client = api();
	await client.connectProvider({ provider: "openrouter", apiKey: "test-key" });
	try {
		const models = (await client.listModels({})).models.filter((model) => model.provider === "openrouter");
		expect(models.length).toBeGreaterThan(0);
		for (const model of models) expect(model.providerName).toBe("OpenRouter");
		// An API key: not a sign-in.
		for (const model of models) expect(model.signIn).toBeUndefined();
	} finally {
		await client.disconnectProvider({ provider: "openrouter" });
	}
	// A sign-in (a subscription) is marked, so a picker can tell it from the same provider's API key.
	const { token } = await client.beginEnrollment({ provider: "anthropic" });
	await client.completeEnrollment({
		provider: "anthropic",
		token,
		credential: { type: "oauth", access: "access", refresh: "refresh", expires: 4_102_444_800_000 },
	});
	try {
		const models = (await client.listModels({})).models.filter((model) => model.provider === "anthropic");
		expect(models.length).toBeGreaterThan(0);
		for (const model of models) expect(model.signIn).toBe(true);
	} finally {
		await client.disconnectProvider({ provider: "anthropic" });
	}
});

it("shows a reaction in an open group chat at once, and after reopening it", async () => {
	const client = api();
	const groupId = `g-react-${crypto.randomUUID().slice(0, 8)}`;
	await env.DB.prepare("INSERT INTO groups (id, account_id, name, lead_bot, members, created_at) VALUES (?, ?, 'React', 'a', '[\"a\",\"b\"]', 1)").bind(groupId, accountId).run();
	await env.DB.prepare("INSERT INTO group_messages (group_id, seq, author, text, at) VALUES (?, 1, 'a', 'Hello', 1)").bind(groupId).run();
	const { ticket } = await client.issueTicket({ scope: "socket" });
	const socket = (await SELF.fetch(`${ORIGIN}/api/socket`, { headers: { upgrade: "websocket", cookie } })).webSocket!;
	socket.accept();
	const frames: ServerFrame[] = [];
	socket.addEventListener("message", (event) => frames.push(decodeFrame(String(event.data)) as ServerFrame));
	socket.send(encodeFrame({ type: "auth", ticket }));
	socket.send(encodeFrame({ type: "subscribe", groupId }));
	const reactionsInView = () =>
		frames.flatMap((frame) => (frame.type === "view" && "groupId" in frame && frame.groupId === groupId ? [frame.view.entries.find((e) => e.id === `${groupId}-1`)] : []));
	const until = async (check: () => boolean) => {
		const deadline = Date.now() + 5_000;
		while (!check() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
	};
	await until(() => reactionsInView().length > 0);
	await client.reactInGroup({ groupId, entryId: `${groupId}-1`, emoji: "👍" });
	await until(() => reactionsInView().some((entry) => entry && "reactions" in entry && !!entry.reactions?.length));
	expect(reactionsInView().at(-1)).toMatchObject({ reactions: [{ emoji: "👍", count: 1, mine: true }] });
	// A client that opens the group later gets it too.
	frames.length = 0;
	socket.send(encodeFrame({ type: "subscribe", groupId }));
	await until(() => reactionsInView().length > 0);
	expect(reactionsInView().at(-1)).toMatchObject({ reactions: [{ emoji: "👍" }] });
	socket.close();
});
