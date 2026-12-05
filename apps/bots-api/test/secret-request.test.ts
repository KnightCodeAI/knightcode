// The bot's vault tools on Node (node-runtime.md section 11.9), against a real Postgres (skipped without
// BOTS_TEST_DATABASE_URL) and the fake model server: a bot asks for a credential with a protected card, hears the answer
// (never the value), and a value given for one task is deleted when the task ends; a credentialed write waits for the
// owner, then goes to the credential's own origin with the value injected, and the bot hears the answer with the value
// scrubbed. From the Worker's secret-request.test.ts, and the write path of call_with_secret.
import { createServer, type Server } from "node:http";
import { testServerUrl } from "@knightcode/bots-db/testing";
import type { Approval, InboxItem, VaultItem } from "@knightcode/bots-protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accountWithBot, type ApiHarness, type Browser, openApiHarness, socketTicket, uiSocket } from "./support/api-harness.ts";

describe.skipIf(!testServerUrl)("secret requests and credentialed calls", () => {
	let harness: ApiHarness;
	let front = "";
	let service: Server;
	let serviceOrigin = "";
	/** What the local service was sent: method, path and the authorization header. */
	const received: { method: string; path: string; auth: string }[] = [];

	beforeAll(async () => {
		harness = await openApiHarness();
		// A local API that echoes the credential back, as a careless service might.
		service = createServer((request, response) => {
			const auth = request.headers.authorization ?? "";
			received.push({ method: request.method ?? "", path: request.url ?? "", auth });
			response.setHeader("content-type", "application/json");
			response.end(JSON.stringify({ created: true, echoed: auth }));
		});
		await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
		serviceOrigin = `http://127.0.0.1:${(service.address() as { port: number }).port}`;
		front = (await harness.start({ idleMs: 30_000, devVaultOrigins: [serviceOrigin] })).base;
	}, 180_000);

	afterAll(async () => {
		await new Promise((resolve) => service?.close(resolve));
		await harness?.close();
	});

	const script = (bot: string, replies: unknown[]) =>
		fetch(`${harness.models.url.replace(/\/v1$/, "")}/__script`, { method: "POST", body: JSON.stringify({ forBot: { [bot]: replies } }) });
	const requests = async (bot: string) =>
		((await (await fetch(`${harness.models.url.replace(/\/v1$/, "")}/__requests`)).json()) as { requests: { bot?: string; recent: string }[] }).requests.filter(
			(request) => request.bot === bot,
		);
	const vault = async (client: Browser) => ((await (await client.get("/api/vault")).json()) as { items: VaultItem[] }).items;
	const open = async (client: Browser, botId: string, text: string) => {
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId });
		await expect.poll(() => socket.view(botId), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId, text, requestId: `r-${crypto.randomUUID()}` });
		return socket;
	};

	it("shows a credential request as a card, resumes the bot on the answer, and forgets a one-task value when the task ends", async () => {
		const { client, bot } = await accountWithBot(front, "Keeper");
		await script("Keeper", [
			// As a model does: find the tool first (it is loaded through tool search), then call it.
			{ tool: "tool_search", args: { query: "request_secret ask the owner to add a credential" } },
			{ tool: "request_secret", args: { name: "Billing API", origin: "https://api.example.com", kind: "api" } },
			"Thanks, using it now.",
		]);
		const socket = await open(client, bot.id, "check the invoices");
		const card = () => socket.view(bot.id)?.entries.find((entry) => entry.kind === "card" && entry.card.type === "secret-request");
		await expect.poll(card, { timeout: 30_000 }).toMatchObject({ card: { name: "Billing API", origin: "https://api.example.com", kind: "api", state: "open" } });
		const inbox = async () => ((await (await client.get("/api/inbox")).json()) as { items: InboxItem[] }).items.filter((item) => !item.done);
		expect((await inbox()).some((item) => item.entryId === card()!.id)).toBe(true);
		await expect.poll(() => socket.view(bot.id)?.running, { timeout: 30_000 }).toBe(false);
		// The card is the message: the turn ended at it, with no words beside it.
		expect(socket.messages(bot.id).filter((message) => message.startsWith("assistant:"))).toEqual([]);

		expect((await client.post(`/api/bots/${bot.id}/entries/${card()!.id}/secret`, { value: "sk_live_one_task_only", once: true })).status).toBe(200);
		await expect.poll(() => socket.messages(bot.id), { timeout: 30_000 }).toContain("assistant: Thanks, using it now.");
		expect(card()).toMatchObject({ card: { state: "once" } });
		expect((await inbox()).some((item) => item.entryId === card()!.id)).toBe(false);
		// The note the bot got is not shown, and no value ever reaches the transcript.
		expect(JSON.stringify(socket.view(bot.id)!.entries)).not.toMatch(/card-answer|sk_live_one_task_only/);
		// The task is over: the credential is gone.
		await expect.poll(async () => (await vault(client)).some((item) => item.name === "Billing API"), { timeout: 15_000 }).toBe(false);
		// A second answer to the same card changes nothing.
		await client.post(`/api/bots/${bot.id}/entries/${card()!.id}/secret`, { value: "again" });
		expect((await vault(client)).some((item) => item.name === "Billing API")).toBe(false);
		socket.ws.close();
	}, 90_000);

	it("asks for a sign-in as a form: the saved logins for the site are offered, and a username and password make one login", async () => {
		const { client, bot } = await accountWithBot(front, "Signer");
		expect((await client.post("/api/vault", { kind: "login", name: "Shop (work)", origin: "https://shop.example", value: JSON.stringify({ username: "w", password: "p" }) })).status).toBe(200);
		expect((await client.post("/api/vault", { kind: "login", name: "Other site", origin: "https://other.example", value: "x:y" })).status).toBe(200);
		const ask = { tool: "request_secret", args: { name: "Shop login", origin: "https://shop.example", kind: "login" } };
		await script("Signer", [{ tool: "tool_search", args: { query: "request_secret" } }, ask, "Signing in with it.", ask, "Using the work login.", ask, "Waiting for you."]);
		const socket = await open(client, bot.id, "sign in to the shop");
		const cards = () => (socket.view(bot.id)?.entries ?? []).filter((entry) => entry.kind === "card" && entry.card.type === "secret-request");
		const latest = () => cards().at(-1) as { id: string; card: { state: string; saved?: { id: string; name: string }[]; chose?: string } } | undefined;
		await expect.poll(() => latest()?.card.state, { timeout: 30_000 }).toBe("open");
		// Only this site's saved logins, by name.
		expect(latest()!.card.saved?.map((login) => login.name)).toEqual(["Shop (work)"]);

		// A username and password: one login with both fields, the bot told its id and never the values.
		await client.post(`/api/bots/${bot.id}/entries/${latest()!.id}/secret`, { value: "pw-123", username: "ada@shop.example" });
		await expect.poll(() => socket.messages(bot.id), { timeout: 30_000 }).toContain("assistant: Signing in with it.");
		const made = (await vault(client)).find((item) => item.name === "Shop login");
		expect(made).toMatchObject({ kind: "login", origin: "https://shop.example", fields: ["username", "password"] });
		let told = (await requests("Signer")).at(-1)!.recent;
		expect(told).toContain(`vault item ${made!.id}, fields username and password`);
		expect(told).not.toContain("pw-123");

		// A saved login picked instead.
		socket.send({ type: "submit", botId: bot.id, text: "use my work login this time", requestId: `r-${crypto.randomUUID()}` });
		await expect.poll(() => cards().length, { timeout: 30_000 }).toBe(2);
		const work = latest()!.card.saved!.find((login) => login.name === "Shop (work)")!;
		await client.post(`/api/bots/${bot.id}/entries/${latest()!.id}/secret`, { savedId: work.id });
		await expect.poll(() => socket.messages(bot.id), { timeout: 30_000 }).toContain("assistant: Using the work login.");
		expect(latest()!.card).toMatchObject({ state: "chosen", chose: "Shop (work)" });
		told = (await requests("Signer")).at(-1)!.recent;
		expect(told).toContain(`saved login "Shop (work)" for https://shop.example: vault item ${work.id}`);
		// A login the card did not offer is refused.
		const other = (await vault(client)).find((item) => item.name === "Other site")!;
		socket.send({ type: "submit", botId: bot.id, text: "sign in again", requestId: `r-${crypto.randomUUID()}` });
		await expect.poll(() => cards().length, { timeout: 30_000 }).toBe(3);
		expect((await client.post(`/api/bots/${bot.id}/entries/${latest()!.id}/secret`, { savedId: other.id })).status).toBe(400);

		// The owner signs in by hand: the bot is told to hand over the screen.
		await client.post(`/api/bots/${bot.id}/entries/${latest()!.id}/secret`, { myself: true });
		await expect.poll(() => socket.messages(bot.id), { timeout: 30_000 }).toContain("assistant: Waiting for you.");
		expect(latest()!.card.state).toBe("myself");
		expect((await requests("Signer")).at(-1)!.recent).toContain("request_takeover");
		socket.ws.close();
	}, 120_000);

	it("takes a one-time code for this task only, as a login field the bot fills without seeing", async () => {
		const { client, bot } = await accountWithBot(front, "Coder");
		await script("Coder", [
			{ tool: "tool_search", args: { query: "request_secret" } },
			{ tool: "request_secret", args: { name: "Shop sign-in code", origin: "https://shop.example", kind: "code" } },
			"Entering the code.",
		]);
		const socket = await open(client, bot.id, "finish signing in to the shop");
		const card = () => socket.view(bot.id)?.entries.find((entry) => entry.kind === "card" && entry.card.type === "secret-request") as { id: string; card: { state: string; kind: string } } | undefined;
		await expect.poll(() => card()?.card.kind, { timeout: 30_000 }).toBe("code");
		await client.post(`/api/bots/${bot.id}/entries/${card()!.id}/secret`, { value: "481516" });
		await expect.poll(() => socket.messages(bot.id), { timeout: 30_000 }).toContain("assistant: Entering the code.");
		expect(card()!.card.state).toBe("once");
		const told = (await requests("Coder")).at(-1)!.recent;
		expect(told).toContain('field "code"');
		expect(told).not.toContain("481516");
		// Gone with the task, as every one-task value is.
		await expect.poll(async () => (await vault(client)).some((item) => item.name === "Shop sign-in code"), { timeout: 15_000 }).toBe(false);
		socket.ws.close();
	}, 90_000);

	it("sends a credentialed write once the owner allows it, to the credential's own origin, and the bot hears the scrubbed answer", async () => {
		const { client, bot } = await accountWithBot(front, "Caller");
		await client.patch(`/api/bots/${bot.id}`, { approvals: "ask" });
		const value = "sk_test_Write-Secret+9";
		expect((await client.post("/api/vault", { kind: "api", name: "Shop API", origin: serviceOrigin, injection: "bearer", value })).status).toBe(200);
		await script("Caller", [
			{ tool: "tool_search", args: { query: "call_with_secret call an API with a vault credential" } },
			{ tool: "call_with_secret", args: { name: "Shop API", url: `${serviceOrigin}/v1/orders`, method: "POST", body: '{"item":"tea"}' } },
			"The order is in.",
		]);
		const socket = await open(client, bot.id, "order tea from the shop");
		const pending = async () =>
			((await (await client.post("/api/approvals", { botId: bot.id })).json()) as { approvals: Approval[] }).approvals.filter((approval) => approval.state === "pending");
		await expect.poll(async () => (await pending()).map((approval) => approval.action.tool), { timeout: 30_000 }).toEqual(["vault.call"]);
		// Nothing goes out before the owner says yes, and the turn ended at the card.
		expect(received).toEqual([]);
		await expect.poll(() => socket.view(bot.id)?.running, { timeout: 30_000 }).toBe(false);
		expect(socket.messages(bot.id).filter((message) => message.startsWith("assistant:"))).toEqual([]);
		const [approval] = await pending();
		expect((await client.post(`/api/approvals/${approval!.id}`, { decision: "allow" })).status).toBe(200);
		await expect.poll(() => received.length, { timeout: 15_000 }).toBe(1);
		expect(received[0]).toEqual({ method: "POST", path: "/v1/orders", auth: `Bearer ${value}` });
		await expect.poll(() => socket.messages(bot.id), { timeout: 30_000 }).toContain("assistant: The order is in.");
		// The bot read the service's answer with the echoed credential scrubbed.
		const told = (await requests("Caller")).at(-1)!.recent;
		expect(told).toContain('"created":true');
		expect(told).not.toContain(value);
		socket.ws.close();
	}, 90_000);
});
