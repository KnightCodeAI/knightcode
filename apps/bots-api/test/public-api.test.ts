// The public API and its MCP server end to end, against a real Postgres (skipped without BOTS_TEST_DATABASE_URL): keys
// made in Settings reach bots from outside, work sent with one is answered on whichever process runs the bot, an
// approval stays with the owner in the app, and a read-only, revoked or limited key gets no further than it should.
import type { OutgoingMail } from "@knightcode/bots-ports";
import type { Approval } from "@knightcode/bots-protocol";
import { testServerUrl } from "@knightcode/bots-db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accountWithBot, type ApiHarness, type Browser, openApiHarness } from "./support/api-harness.ts";

describe.skipIf(!testServerUrl)("public api", () => {
	let harness: ApiHarness;
	let front = "";
	let other = "";
	const mail: OutgoingMail[] = [];

	beforeAll(async () => {
		harness = await openApiHarness();
		const channels = { slack: {}, mail: { send: async (message: OutgoingMail) => void mail.push(message) } };
		front = (await harness.start({ idleMs: 30_000, channels })).base;
		other = (await harness.start({ idleMs: 30_000, channels })).base;
	}, 180_000);

	afterAll(async () => {
		await harness?.close();
	});

	const answering = (bot: string, replies: (string | { tool: string; args: Record<string, unknown> })[]) =>
		fetch(`${harness.models.url.replace(/\/v1$/, "")}/__script`, { method: "POST", body: JSON.stringify({ forBot: { [bot]: replies } }) });
	const userMessages = async (bot: string) => {
		const { requests } = (await (await fetch(`${harness.models.url.replace(/\/v1$/, "")}/__requests`)).json()) as { requests: { bot?: string; user: string }[] };
		return requests.filter((request) => request.bot === bot).map((request) => request.user);
	};
	const makeKey = async (client: Browser, body: Record<string, unknown>) => {
		const response = await client.post("/api/account/api-keys", body);
		expect(response.status).toBe(200);
		return (await response.json()) as { key: string; apiKey: { id: string; hint: string } };
	};
	const v1 = (base: string, key: string, path: string, init: { method?: string; body?: unknown } = {}) =>
		fetch(`${base}${path}`, {
			method: init.method ?? "GET",
			headers: { authorization: `Bearer ${key}`, ...(init.body ? { "content-type": "application/json" } : {}) },
			...(init.body ? { body: JSON.stringify(init.body) } : {}),
		});

	it("lists bots, sends work and waits for the answer, and shows it in Settings and the security log", async () => {
		const { client, bot } = await accountWithBot(front, "Scripted");
		await answering("Scripted", ["The report is ready."]);
		const { key, apiKey } = await makeKey(client, { name: "Nightly script", scope: "work" });
		expect(key).toMatch(/^kcb_[A-Za-z0-9_-]{40,}$/);
		expect(apiKey.hint).toBe(key.slice(-4));
		// The key is shown once: the list has only its last characters.
		const listed = (await (await client.get("/api/account/api-keys")).json()) as { keys: { name: string; hint: string }[] };
		expect(listed.keys).toMatchObject([{ name: "Nightly script", hint: key.slice(-4) }]);
		expect(JSON.stringify(listed)).not.toContain(key);

		const bots = (await (await v1(other, key, "/v1/bots")).json()) as { bots: { id: string; name: string }[] };
		expect(bots.bots).toEqual([expect.objectContaining({ id: bot.id, name: "Scripted", paused: false })]);
		// By name, any case, on the other process.
		const sent = await v1(other, key, "/v1/bots/scripted/work", { method: "POST", body: { text: "Write the nightly report", wait: 30 } });
		expect(sent.status).toBe(201);
		const { work } = (await sent.json()) as { work: { id: string; status: string; reply?: string; chat: string } };
		expect(work).toMatchObject({ status: "done", reply: "The report is ready." });
		expect(work.chat).toMatch(new RegExp(`/bots/${bot.id}$`));
		expect(await userMessages("Scripted")).toContain("Write the nightly report");
		// Read back later, and listed for the key.
		expect(((await (await v1(front, key, `/v1/work/${work.id}`)).json()) as { work: { status: string } }).work.status).toBe("done");
		expect(((await (await v1(front, key, "/v1/work")).json()) as { work: { id: string }[] }).work.map((one) => one.id)).toEqual([work.id]);
		// The owner's chat has it, and so does the chat reader.
		const messages = ((await (await v1(front, key, `/v1/bots/${bot.id}/messages`)).json()) as { messages: { from: string; text: string }[] }).messages;
		expect(messages.map((message) => message.text)).toEqual(expect.arrayContaining(["Write the nightly report", "The report is ready."]));
		expect(((await (await client.get("/api/account/api-tasks")).json()) as { tasks: { status: string }[] }).tasks).toMatchObject([{ status: "done" }]);
		const log = ((await (await client.get("/api/security-events")).json()) as { events: { text: string }[] }).events.map((event) => event.text);
		expect(log).toContain(`Made the API key "Nightly script" (sends work, ends ${key.slice(-4)})`);
	}, 60_000);

	it("leaves an approval to the owner in the app, and the work hears the answer that follows", async () => {
		const { client, bot } = await accountWithBot(front, "Careful");
		await answering("Careful", [{ tool: "send_email", args: { to: "dana@example.com", subject: "Hi", body: "hello" } }, "", "Sorry, the mail could not go."]);
		const { key } = await makeKey(client, { name: "Agent", scope: "work" });
		const { work } = (await (await v1(front, key, `/v1/bots/${bot.id}/work`, { method: "POST", body: { text: "Mail Dana", wait: 30 } })).json()) as {
			work: { id: string; status: string; note?: string };
		};
		expect(work.status).toBe("waiting");
		expect(work.note).toMatch(/^Email dana@example.com[\s\S]*\nWaiting for the owner's answer in KnightCode Bots: https?:\/\/\S+\/bots\//);
		// "yes" through the key answers nothing: it is work for the bot like any other.
		const [approval] = ((await (await client.post("/api/approvals", { botId: bot.id })).json()) as { approvals: Approval[] }).approvals;
		expect(approval?.state).toBe("pending");
		const answered = await fetch(`${other}/api/approvals/${approval!.id}`, {
			method: "POST",
			headers: { cookie: client.cookie(), origin: other, "content-type": "application/json" },
			body: JSON.stringify({ decision: "allow" }),
		});
		expect(answered.status).toBe(200);
		await expect
			.poll(async () => ((await (await v1(front, key, `/v1/work/${work.id}`)).json()) as { work: { reply?: string } }).work.reply, { timeout: 30_000 })
			.toBe("Sorry, the mail could not go.");
	}, 60_000);

	it("hears the bot's word once an approved action went through", async () => {
		const { client, bot } = await accountWithBot(front, "Sender");
		const handle = `h${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}`;
		await client.post("/api/account/handle", { handle });
		expect((await client.put(`/api/bots/${bot.id}/address`, { local: "sender" })).status).toBe(200);
		await answering("Sender", [{ tool: "send_email", args: { to: "lee@example.com", subject: "Friday", body: "See you Friday" } }, "", "Sent Lee the note."]);
		const { key } = await makeKey(client, { name: "Agent", scope: "work" });
		const { work } = (await (await v1(front, key, `/v1/bots/${bot.id}/work`, { method: "POST", body: { text: "Tell Lee see you Friday", wait: 30 } })).json()) as {
			work: { id: string; status: string };
		};
		expect(work.status).toBe("waiting");
		const [approval] = ((await (await client.post("/api/approvals", { botId: bot.id })).json()) as { approvals: Approval[] }).approvals;
		const answered = await fetch(`${other}/api/approvals/${approval!.id}`, {
			method: "POST",
			headers: { cookie: client.cookie(), origin: other, "content-type": "application/json" },
			body: JSON.stringify({ decision: "allow" }),
		});
		expect(answered.status).toBe(200);
		await expect.poll(() => mail.map((one) => one.to), { timeout: 20_000 }).toContain("lee@example.com");
		await expect
			.poll(async () => ((await (await v1(front, key, `/v1/work/${work.id}`)).json()) as { work: { status: string; reply?: string } }).work, { timeout: 30_000 })
			.toMatchObject({ status: "done", reply: "Sent Lee the note." });
		expect((await userMessages("Sender")).at(-1)).toMatch(/"Email lee@example.com: Friday" was allowed and is done/);
	}, 60_000);

	it("refuses work from a read-only key, any request from a revoked key, and bots a limited key does not reach", async () => {
		const { client, bot } = await accountWithBot(front, "Guarded");
		const second = (await (await client.post("/api/bots", { name: "Hidden" })).json()) as { id: string };
		const reader = await makeKey(client, { name: "Reader", scope: "read" });
		const refused = await v1(front, reader.key, `/v1/bots/${bot.id}/work`, { method: "POST", body: { text: "do it" } });
		expect(refused.status).toBe(403);
		expect(((await refused.json()) as { error: string }).error).toBe("read_only_key");
		expect(await userMessages("Guarded")).toEqual([]);

		const limited = await makeKey(client, { name: "Limited", scope: "work", bots: [bot.id] });
		expect(((await (await v1(front, limited.key, "/v1/bots")).json()) as { bots: { id: string }[] }).bots.map((one) => one.id)).toEqual([bot.id]);
		expect((await v1(front, limited.key, `/v1/bots/${second.id}/messages`)).status).toBe(404);

		expect((await client.delete(`/api/account/api-keys/${reader.apiKey.id}`)).status).toBe(200);
		expect((await v1(front, reader.key, "/v1/bots")).status).toBe(401);
		expect((await v1(front, "kcb_not-a-real-key", "/v1/bots")).status).toBe(401);
		// The session cookie is no key.
		expect((await fetch(`${front}/v1/bots`, { headers: { cookie: client.cookie() } })).status).toBe(401);
		// Another account's bot is unknown to this key.
		const stranger = await accountWithBot(front, "Stranger");
		expect((await v1(front, limited.key, `/v1/bots/${stranger.bot.id}/messages`)).status).toBe(404);
	}, 60_000);

	it("serves the same as an MCP server: initialize, tools/list, send_work", async () => {
		const { client } = await accountWithBot(front, "Agented");
		await answering("Agented", ["Done from MCP."]);
		const { key } = await makeKey(client, { name: "Claude", scope: "work" });
		const rpc = async (body: unknown) => (await (await v1(front, key, "/v1/mcp", { method: "POST", body })).json()) as Record<string, any>;
		const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
		expect(init.result).toMatchObject({ protocolVersion: "2025-06-18", serverInfo: { name: "knightcode-bots" }, capabilities: { tools: {} } });
		// A notification has no answer.
		expect((await v1(front, key, "/v1/mcp", { method: "POST", body: { jsonrpc: "2.0", method: "notifications/initialized" } })).status).toBe(202);
		const tools = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
		expect(tools.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["list_bots", "read_chat", "send_work", "check_work", "list_work"]);
		const call = await rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "send_work", arguments: { bot: "Agented", text: "Say done", wait_seconds: 30 } } });
		expect(call.result.isError).toBeUndefined();
		expect(call.result.content[0].text).toMatch(/^Done\. The bot answered:\nDone from MCP\./);
		const missing = await rpc({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "read_chat", arguments: { bot: "Nobody" } } });
		expect(missing.result).toMatchObject({ isError: true });
		expect((await fetch(`${front}/v1/mcp`, { method: "GET", headers: { authorization: `Bearer ${key}` } })).status).toBe(405);
	}, 60_000);
});
