// The inbox and pushes on Node (node-runtime.md section 11.9), against a real Postgres (skipped without
// BOTS_TEST_DATABASE_URL): an approval's item and the bot's needs-you, suggestions (the cap, the card, its answers), an
// expired approval, a note waiting for the owner, tasks and the catch-up through the routes, and pushes held while the
// owner is active. From the Worker's inbox.test.ts (its first three cases and the last) and push.test.ts (its first
// three cases); the user object's calls became the routes, the inbox store and the inbox's edges.
import type { ActionRecord, WriteAdapter } from "@knightcode/bots-core/actions";
import { type BotInboxConfig, flushPushes, notifyOwner, ownerPresence } from "@knightcode/bots-adapters";
import { base64url, fromBase64url } from "@knightcode/bots-core/auth";
import { ACTIVE_MS, addSubscription, Inbox, maySuggest, recordDismissal, recordSuggestion, setPreviewsAllowed, setPushTransport, SUGGESTIONS_PER_DAY, suggestTool } from "@knightcode/bots-core/inbox";
import { NotesStore } from "@knightcode/bots-core/memory";
import { hostEntries } from "@knightcode/bots-core/threads";
import { scopedDatabase } from "@knightcode/bots-db";
import { testServerUrl } from "@knightcode/bots-db/testing";
import type { Bot, CatchUp, InboxItem, Task } from "@knightcode/bots-protocol";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { accountWithBot, type ApiHarness, type Browser, openApiHarness, socketTicket, uiSocket } from "./support/api-harness.ts";

/** The Worker test's VAPID keys (test values only). */
const VAPID = {
	publicKey: "BLtNfT_HbYjlAJeSSN1IjVrICQmZ2Znziz4jjHPJpULIhKlS0_2uTcl_iSQdIerJOcTmWH4658kCIXfzeNvIiWI",
	privateKey: "e_yON4PMcfC5CstZ_Aye7dvjIitnKezFUJ0amJbNK-o",
	subject: "mailto:support@knightcode.dev",
};

type Sent = { endpoint: string; authorization: string; payload: { title: string; body?: string; path?: string } };

describe.skipIf(!testServerUrl)("inbox", () => {
	let harness: ApiHarness;
	let front = "";
	let pool: pg.Pool;
	let sent: Sent[] = [];
	const flushJobs: { accountId: string; runAt?: Date }[] = [];
	const subscriber = { keys: undefined as unknown as CryptoKeyPair, publicRaw: new Uint8Array(), auth: new Uint8Array(16) };
	const mail: WriteAdapter = { id: "email.send", kind: "neither", send: async (_action: ActionRecord) => ({ ok: true }) };

	beforeAll(async () => {
		harness = await openApiHarness();
		front = (await harness.start({ idleMs: 30_000, adapters: new Map([["email.send", mail]]) })).base;
		pool = new pg.Pool({ connectionString: harness.database.runtimeUrl, max: 2 });
		subscriber.keys = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
		subscriber.publicRaw = new Uint8Array((await crypto.subtle.exportKey("raw", subscriber.keys.publicKey)) as ArrayBuffer);
		crypto.getRandomValues(subscriber.auth);
		setPushTransport((async (input: RequestInfo | URL, init?: RequestInit) => {
			const headers = new Headers(init?.headers);
			expect(headers.get("content-encoding")).toBe("aes128gcm");
			sent.push({ endpoint: String(input), authorization: headers.get("authorization") ?? "", payload: (await decrypt(new Uint8Array(init!.body as Uint8Array))) as Sent["payload"] });
			return new Response(null, { status: 201 });
		}) as typeof fetch);
	}, 180_000);

	afterEach(() => {
		sent = [];
	});

	afterAll(async () => {
		setPushTransport(undefined);
		await pool?.end();
		await harness?.close();
	});

	const db = () => scopedDatabase(pool);
	const inbox = (accountId: string) => <T>(work: (inbox: Inbox) => Promise<T>) => db().account(accountId, (sql) => work(new Inbox(sql, accountId)));
	const itemsOf = async (client: Browser) => ((await (await client.get("/api/inbox")).json()) as { items: InboxItem[]; tasks: Task[] });
	const botOf = async (client: Browser, botId: string) => (await (await client.get(`/api/bots/${botId}`)).json()) as Bot;
	/** The next replies of one bot (by the "You are <name>" line of its prompt); `byBot` registers it first. */
	const forBot = (body: unknown) => fetch(`${harness.models.url.replace(/\/v1$/, "")}/__script`, { method: "POST", body: JSON.stringify(body) });
	const say = async (client: Browser, botId: string, text: string, requestId: string) => {
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId });
		await expect.poll(() => socket.view(botId), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId, text, requestId });
		return socket;
	};

	it("clears an approval's inbox item when it is answered, and the bot waits on the owner until then", async () => {
		const { client, bot } = await accountWithBot(front, "Asker");
		await harness.script([{ tool: "send_email", args: { to: "jo@example.com", subject: "Hi", body: "Hello" } }, "asked"], undefined, true);
		const socket = await say(client, bot.id, "email Jo", "r-inbox");
		await expect.poll(async () => (await itemsOf(client)).items.find((item) => item.kind === "approval"), { timeout: 20_000 }).toBeDefined();
		const item = (await itemsOf(client)).items.find((candidate) => candidate.kind === "approval")!;
		expect(item).toMatchObject({ botId: bot.id, done: false, approvalId: expect.any(String), title: "Email jo@example.com: Hi" });
		// The open approval puts the bot's sidebar row in needs-you, and answering it takes it out.
		expect((await botOf(client, bot.id)).needsYou).toBe(true);
		const answered = (await (await client.post(`/api/approvals/${item.approvalId}`, { decision: "deny" })).json()) as { result: string };
		expect(answered.result).toBe("revoked");
		expect((await botOf(client, bot.id)).needsYou).toBe(false);
		expect((await itemsOf(client)).items.find((candidate) => candidate.id === item.id)).toMatchObject({ done: true, read: true });
		socket.ws.close();
	}, 60_000);

	it("drops an approval no one answered within its day from Waiting", async () => {
		const { client, bot, accountId } = await accountWithBot(front, "Expired");
		const item = await inbox(accountId)((store) => store.add({ kind: "approval", botId: bot.id, title: "Keep using the computer", approvalId: `apr_${crypto.randomUUID()}` }));
		expect((await botOf(client, bot.id)).needsYou).toBe(true);
		// Asked 25 hours ago: the card can no longer be answered.
		await harness.database.query("UPDATE inbox_items SET created_at = $1 WHERE id = $2", [Date.now() - 25 * 60 * 60_000, item.id]);
		expect(await inbox(accountId)((store) => store.list())).toEqual([]);
		expect((await botOf(client, bot.id)).needsYou).toBe(false);
	}, 60_000);

	it("keeps suggestions silent until enabled and stops at the daily cap", async () => {
		const { client, bot, accountId } = await accountWithBot(front, "Suggester");
		const scope = { accountId, botId: bot.id };
		await db().account(accountId, async (sql) => {
			const now = Date.UTC(2026, 10, 2, 12);
			expect(await maySuggest(sql, scope, { enabled: false, kind: "invoices", now })).toMatchObject({ ok: false, reason: expect.stringMatching(/off/) });
			for (let i = 0; i < SUGGESTIONS_PER_DAY; i++) {
				expect((await maySuggest(sql, scope, { enabled: true, kind: "invoices", now })).ok).toBe(true);
				await recordSuggestion(sql, scope, { kind: "invoices", title: `chase ${i}`, now });
			}
			expect(await maySuggest(sql, scope, { enabled: true, kind: "invoices", now })).toMatchObject({ ok: false, reason: expect.stringMatching(/a day/) });
			// A dismissed kind waits before coming back, longer each time.
			const tomorrow = now + 86_400_000 + 1;
			await recordDismissal(sql, scope, "renewals", tomorrow);
			expect((await maySuggest(sql, scope, { enabled: true, kind: "renewals", now: tomorrow + 1_000 })).ok).toBe(false);
			expect((await maySuggest(sql, scope, { enabled: true, kind: "renewals", now: tomorrow + 86_400_000 + 1 })).ok).toBe(true);
		});
		// Through the bot's tool: off by default, so nothing reaches the inbox.
		let shown = 0;
		const tool = suggestTool({ database: db(), accountId, botId: bot.id, suggested: async () => void shown++ });
		const result = (await tool.execute({ title: "Chase overdue invoices", kind: "invoices" } as never, undefined as never, undefined as never)) as { output: { text: string }[] };
		expect(result.output[0]!.text).toMatch(/Not shown/);
		expect(shown).toBe(0);
		expect((await itemsOf(client)).items.filter((item) => item.kind === "suggestion")).toEqual([]);
	}, 60_000);

	it("a suggestion is a card with Do it / Not now: accepting starts the bot on it, dismissing makes that kind rarer", async () => {
		await forBot({ byBot: { Proposer: "ok" } });
		const { client, bot, accountId } = await accountWithBot(front, "Proposer");
		await client.patch(`/api/bots/${bot.id}`, { suggestions: true });
		const suggest = (title: string, kind: string) =>
			forBot({ forBot: { Proposer: [{ tool: "tool_search", args: { query: "suggest_work" } }, { tool: "suggest_work", args: { title, kind } }, "Suggested."] } });
		const cards = async () =>
			(await db().account(accountId, (sql) => hostEntries(sql, bot.id))).flatMap((entry) =>
				entry.kind === "card" && entry.card.type === "suggestion" ? [{ entryId: entry.id, ...entry.card }] : [],
			);
		await suggest("Daily inbox digest", "digest");
		const socket = await say(client, bot.id, "Anything I should do?", "r-suggest-1");
		await expect.poll(cards, { timeout: 20_000 }).toHaveLength(1);
		const [card] = await cards();
		expect(card).toMatchObject({ text: "Daily inbox digest", state: "open" });
		expect((await itemsOf(client)).items.find((item) => item.entryId === card!.entryId)).toMatchObject({ kind: "suggestion", done: false });
		await expect.poll(() => socket.view(bot.id)?.entries.some((entry) => entry.kind === "message" && entry.text === "Suggested."), { timeout: 20_000 }).toBe(true);
		await forBot({ forBot: { Proposer: ["On it."] } });
		expect((await client.post(`/api/suggestions/${card!.suggestionId}`, { accept: true })).status).toBe(200);
		expect((await cards())[0]).toMatchObject({ state: "accepted" });
		expect((await itemsOf(client)).items.find((item) => item.entryId === card!.entryId)).toMatchObject({ done: true });
		await expect.poll(() => socket.view(bot.id)?.entries.some((entry) => entry.kind === "message" && entry.text === "On it."), { timeout: 20_000 }).toBe(true);
		// The note telling the bot is not shown as a message from the owner.
		expect(socket.view(bot.id)?.entries.some((entry) => entry.kind === "message" && entry.text.includes("accepted your suggestion"))).toBe(false);
		// Dismissed: the same kind is not suggested again straight away.
		await suggest("Weekly report", "report");
		socket.send({ type: "submit", botId: bot.id, text: "Anything else?", requestId: "r-suggest-2" });
		await expect.poll(async () => (await cards()).find((c) => c.text === "Weekly report"), { timeout: 20_000 }).toBeDefined();
		const report = (await cards()).find((c) => c.text === "Weekly report")!;
		await client.post(`/api/suggestions/${report.suggestionId}`, { accept: false });
		expect((await cards()).find((c) => c.text === "Weekly report")).toMatchObject({ state: "dismissed" });
		await db().account(accountId, async (sql) => expect((await maySuggest(sql, { accountId, botId: bot.id }, { enabled: true, kind: "report" })).ok).toBe(false));
		expect((await client.post("/api/suggestions/sug_missing", { accept: true })).status).toBe(404);
		socket.ws.close();
	}, 90_000);

	it("tells the owner about a note waiting for their OK until they keep or delete it", async () => {
		const { client, bot, accountId } = await accountWithBot(front, "Rememberer");
		const notes = <T>(work: (store: NotesStore) => Promise<T>) => db().account(accountId, (sql) => work(new NotesStore(sql, accountId, bot.id)));
		await notes((store) => store.write({ name: "vendor", description: "the vendor's bank details", body: "IBAN ...", outside: true }));
		// Written again while it waits: still one item.
		await notes((store) => store.write({ name: "vendor", description: "the vendor's bank details", body: "IBAN ...", outside: true }));
		const waiting = (await itemsOf(client)).items.filter((item) => item.kind === "review" && !item.done);
		expect(waiting).toEqual([expect.objectContaining({ botId: bot.id, title: "Rememberer wants to remember: the vendor's bank details", entryId: `note:${bot.id}:vendor` })]);
		expect((await client.post(`/api/bots/${bot.id}/notes/vendor/approve`, {})).status).toBe(200);
		expect((await itemsOf(client)).items.find((item) => item.id === waiting[0]!.id)).toMatchObject({ done: true });
		await notes((store) => store.write({ name: "other", description: "a second", body: "x", outside: true }));
		await client.delete(`/api/bots/${bot.id}/notes/other`);
		expect((await itemsOf(client)).items.filter((item) => item.kind === "review" && !item.done)).toEqual([]);
	}, 60_000);

	it("keeps tasks and the items' marks, and writes a catch-up only after time away with something to say", async () => {
		const { client, bot, accountId } = await accountWithBot(front, "Catcher");
		// The first visit counts as being here: nothing has happened since.
		expect(((await (await client.get("/api/catch-up")).json()) as { catchUp: CatchUp | null }).catchUp).toBeNull();
		const task = (await (await client.post("/api/tasks", { title: "Renew the domain", ownerBotId: bot.id })).json()) as Task;
		expect(task).toMatchObject({ title: "Renew the domain", status: "open", source: "user", ownerBotId: bot.id });
		expect(await (await client.patch(`/api/tasks/${task.id}`, { status: "done", title: "Renew knightcode.dev" })).json()).toMatchObject({ status: "done", title: "Renew knightcode.dev" });
		expect((await client.patch("/api/tasks/task_missing", { status: "done" })).status).toBe(404);
		const item = await inbox(accountId)((store) => store.add({ kind: "question", botId: bot.id, title: "Which plan?" }));
		expect(await (await client.patch(`/api/inbox/${item.id}`, { pinned: true, read: true })).json()).toMatchObject({ pinned: true, read: true, done: false });
		expect((await itemsOf(client)).tasks.map((t) => t.id)).toEqual([task.id]);
		// Away five hours: what waits on the owner is in the catch-up.
		await harness.database.query("UPDATE account_docs SET value = $1 WHERE account_id = $2 AND key = 'last_activity'", [JSON.stringify(Date.now() - 5 * 60 * 60_000), accountId]);
		await harness.database.query("UPDATE inbox_items SET created_at = $1 WHERE id = $2", [Date.now() - 60 * 60_000, item.id]);
		const caught = ((await (await client.get("/api/catch-up")).json()) as { catchUp: CatchUp }).catchUp;
		expect(caught).toMatchObject({ summary: "1 update while you were away.", waiting: [expect.objectContaining({ id: item.id })], finished: [], failed: [] });
		// Back now: nothing more.
		expect(((await (await client.get("/api/catch-up")).json()) as { catchUp: CatchUp | null }).catchUp).toBeNull();
	}, 60_000);

	// ─── Pushes ───────────────────────────────────────────────────────────────

	/** An account with a push subscription and a bot named Scout set to notify on `level`. */
	const pushAccount = async (previews = false, level: "finish" | "input" | "never" = "finish") => {
		const { client, bot, accountId } = await accountWithBot(front, "Scout");
		await client.patch(`/api/bots/${bot.id}`, { notify: level });
		const subscription = { endpoint: `https://push.example/send/${accountId}`, keys: { p256dh: base64url(subscriber.publicRaw), auth: base64url(subscriber.auth) } };
		expect((await client.post("/api/push", { subscription })).status).toBe(200);
		await db().account(accountId, (sql) => setPreviewsAllowed(sql, accountId, previews));
		const config: BotInboxConfig = { pool, database: db(), jobs: { add: async (_name, payload, options) => void flushJobs.push({ accountId: (payload as { accountId: string }).accountId, ...(options?.runAt ? { runAt: options.runAt } : {}) }) }, push: VAPID };
		return { client, bot, accountId, config };
	};

	it("sends no push while the owner is active, and one push once they are away", async () => {
		const { bot, accountId, config } = await pushAccount();
		const now = Date.now();
		await ownerPresence(config, accountId, true, now);
		expect(flushJobs.at(-1)).toEqual({ accountId, runAt: new Date(now + ACTIVE_MS) });
		await notifyOwner(config, accountId, bot.id, "finish", "Here is the summary you asked for.");
		await notifyOwner(config, accountId, bot.id, "input", "Approve it?");
		expect(sent).toEqual([]);
		// Still active a moment later: nothing yet, and the flush comes back when they leave.
		await flushPushes(config, accountId, now + ACTIVE_MS - 1);
		expect(sent).toEqual([]);
		await flushPushes(config, accountId, now + ACTIVE_MS + 1);
		expect(sent).toHaveLength(1);
		expect(sent[0]!.payload).toEqual({ title: "KnightCode Bots", body: "2 updates from Scout", path: "/inbox", tag: "held" });
		// The VAPID token verifies with the server's public key and names the push service's origin.
		const [, token, k] = /^vapid t=([\w-]+\.[\w-]+\.[\w-]+), k=([\w-]+)$/.exec(sent[0]!.authorization)!;
		expect(k).toBe(VAPID.publicKey);
		const [header, claims, signature] = token!.split(".");
		const verifier = await crypto.subtle.importKey("raw", fromBase64url(k!), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
		expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, verifier, fromBase64url(signature!), new TextEncoder().encode(`${header}.${claims}`))).toBe(true);
		expect(JSON.parse(new TextDecoder().decode(fromBase64url(claims!)))).toMatchObject({ aud: "https://push.example" });
		// Nothing left to send.
		await flushPushes(config, accountId, now + ACTIVE_MS + 2);
		expect(sent).toHaveLength(1);
		// Leaving outright sends what is held at once.
		await ownerPresence(config, accountId, true);
		await notifyOwner(config, accountId, bot.id, "finish", "Again.");
		await ownerPresence(config, accountId, false);
		expect(sent).toHaveLength(2);
	}, 60_000);

	it("sends nothing for a bot set to never, and only input for a bot set to input", async () => {
		const never = await pushAccount(false, "never");
		await ownerPresence(never.config, never.accountId, false);
		await notifyOwner(never.config, never.accountId, never.bot.id, "finish", "x");
		await notifyOwner(never.config, never.accountId, never.bot.id, "input", "x");
		const input = await pushAccount(false, "input");
		await ownerPresence(input.config, input.accountId, false);
		await notifyOwner(input.config, input.accountId, input.bot.id, "finish", "x");
		expect(sent).toEqual([]);
		await notifyOwner(input.config, input.accountId, input.bot.id, "input", "Approve sending the invoice?");
		expect(sent.map((push) => push.payload.body)).toEqual(["Needs your input"]);
	}, 60_000);

	it("carries no message content beyond the preview the owner allowed, and drops a subscription the service says is gone", async () => {
		const secret = "the account number is 12345678";
		const reply = `Done. I compared the three quotes and picked the cheapest one, which also arrives first; ${secret}`;
		const hidden = await pushAccount(false);
		await ownerPresence(hidden.config, hidden.accountId, false);
		await notifyOwner(hidden.config, hidden.accountId, hidden.bot.id, "finish", reply);
		expect(JSON.stringify(sent[0]!.payload)).not.toMatch(/quotes|12345678/);
		expect(sent[0]!.payload).toEqual({ title: "Scout", body: "Finished", path: `/bots/${hidden.bot.id}`, tag: hidden.bot.id });
		const shown = await pushAccount(true);
		await ownerPresence(shown.config, shown.accountId, false);
		await notifyOwner(shown.config, shown.accountId, shown.bot.id, "finish", reply);
		const body = sent[1]!.payload.body!;
		expect(body.length).toBeLessThanOrEqual(80);
		expect(body.startsWith("Done. I compared the three quotes")).toBe(true);
		expect(body).not.toContain("12345678");
		// The push service says the subscription is gone: it is dropped.
		setPushTransport((async () => new Response(null, { status: 410 })) as typeof fetch);
		try {
			await notifyOwner(shown.config, shown.accountId, shown.bot.id, "finish", "again");
		} finally {
			setPushTransport((async (input: RequestInfo | URL, init?: RequestInit) => {
				sent.push({ endpoint: String(input), authorization: new Headers(init?.headers).get("authorization") ?? "", payload: (await decrypt(new Uint8Array(init!.body as Uint8Array))) as Sent["payload"] });
				return new Response(null, { status: 201 });
			}) as typeof fetch);
		}
		expect((await harness.database.query("SELECT 1 FROM push_subscriptions WHERE account_id = $1", [shown.accountId])).rowCount).toBe(0);
		// A subscription that is not https is refused at the route.
		expect((await shown.client.post("/api/push", { subscription: { endpoint: "http://push.example/x", keys: { p256dh: "a", auth: "b" } } })).status).toBe(400);
		await db().account(shown.accountId, (sql) => addSubscription(sql, shown.accountId, { endpoint: "https://push.example/y", keys: { p256dh: "a", auth: "b" } }));
		expect((await shown.client.delete(`/api/push?endpoint=${encodeURIComponent("https://push.example/y")}`)).status).toBe(200);
		expect((await harness.database.query("SELECT 1 FROM push_subscriptions WHERE account_id = $1", [shown.accountId])).rowCount).toBe(0);
	}, 60_000);

	/** What the browser does: decrypt an aes128gcm push with the subscription's private key (RFC 8291). */
	async function decrypt(body: Uint8Array): Promise<unknown> {
		const encoder = new TextEncoder();
		const concat = (...parts: Uint8Array[]) => {
			const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
			let o = 0;
			for (const p of parts) out.set(p, (o += p.length) - p.length);
			return out;
		};
		const hkdf = async (salt: Uint8Array<ArrayBuffer>, ikm: Uint8Array<ArrayBuffer>, info: Uint8Array<ArrayBuffer>, bytes: number) => {
			const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
			return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, bytes * 8));
		};
		const salt = body.slice(0, 16);
		const idLength = body[20]!;
		const asPublic = body.slice(21, 21 + idLength);
		const sealed = body.slice(21 + idLength);
		const asKey = await crypto.subtle.importKey("raw", asPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
		const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: asKey }, subscriber.keys.privateKey, 256));
		const ikm = await hkdf(subscriber.auth, shared, concat(encoder.encode("WebPush: info\0"), subscriber.publicRaw, asPublic), 32);
		const cek = await hkdf(salt, ikm, encoder.encode("Content-Encoding: aes128gcm\0"), 16);
		const nonce = await hkdf(salt, ikm, encoder.encode("Content-Encoding: nonce\0"), 12);
		const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]);
		const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, key, sealed));
		expect(plain.at(-1)).toBe(2);
		return JSON.parse(new TextDecoder().decode(plain.slice(0, -1)));
	}
});

