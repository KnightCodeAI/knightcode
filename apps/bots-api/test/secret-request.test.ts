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
			((await (await client.get(`/api/approvals?botId=${bot.id}`)).json()) as { approvals: Approval[] }).approvals.filter((approval) => approval.state === "pending");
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
