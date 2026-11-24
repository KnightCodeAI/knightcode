// The bot's own tools on Node (node-runtime.md section 11.17), against a real Postgres (skipped without
// BOTS_TEST_DATABASE_URL) and the fake model server: a reply lists the tools its run called (set_status), update_bot
// renames the bot and refuses widening its powers, and the owner's tool switches reach the settings screen and the
// model. From the Worker's show-tools.test.ts, with update_bot and the switches driven through a run.
import { testServerUrl } from "@knightcode/bots-db/testing";
import type { Bot } from "@knightcode/bots-protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accountWithBot, type ApiHarness, openApiHarness, socketTicket, uiSocket } from "./support/api-harness.ts";

describe.skipIf(!testServerUrl)("bot tools", () => {
	let harness: ApiHarness;
	let front = "";

	beforeAll(async () => {
		harness = await openApiHarness();
		front = (await harness.start({ idleMs: 30_000 })).base;
	}, 180_000);

	afterAll(async () => {
		await harness?.close();
	});

	const model = (path: string, body?: unknown) =>
		fetch(`${harness.models.url.replace(/\/v1$/, "")}${path}`, body === undefined ? {} : { method: "POST", body: JSON.stringify(body) });
	const requests = async (bot: string) =>
		((await (await model("/__requests")).json()) as { requests: { bot?: string; user: string; recent: string; tool?: string; tools: string[]; toolBytes: number }[] }).requests.filter(
			(request) => request.bot === bot,
		);
	/** The bot's run for `text`, to its end; the socket stays open for the view. */
	const run = async (client: Parameters<typeof socketTicket>[0], botId: string, text: string, requestId: string) => {
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId });
		await expect.poll(() => socket.view(botId), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId, text, requestId });
		await expect.poll(() => socket.view(botId)?.running, { timeout: 30_000 }).toBe(true);
		await expect.poll(() => socket.view(botId)?.running, { timeout: 30_000 }).toBe(false);
		return socket;
	};
	const replies = (socket: Awaited<ReturnType<typeof run>>, botId: string) =>
		(socket.view(botId)?.entries ?? []).flatMap((entry) => (entry.kind === "message" && entry.role === "assistant" ? [entry] : []));

	// From the Worker's tools.test.ts: what the model is sent with every request stays within the tool budget.
	it("keeps the tools sent with every request within budget, with the computer's tools by default and without them once it is off", async () => {
		const TOOL_BUDGET_BYTES = 9.5 * 1024;
		const { client, bot } = await accountWithBot(front, "Budgeter");
		await model("/__script", { forBot: { Budgeter: ["One.", "Two."] } });
		(await run(client, bot.id, "hello", "r-budget-1")).ws.close();
		const first = (await requests("Budgeter")).at(-1) !;
		expect(first.tools).toEqual(expect.arrayContaining(["show_screen", "save_page", "browser_navigate", "tool_search"]));
		// Deferred tools cost nothing until tool_search loads them.
		expect(first.tools).not.toContain("share_file");
		expect(first.toolBytes).toBeGreaterThan(0);
		expect(first.toolBytes).toBeLessThan(TOOL_BUDGET_BYTES);
		await client.patch(`/api/bots/${bot.id}`, { computerAccess: false });
		(await run(client, bot.id, "again", "r-budget-2")).ws.close();
		const second = (await requests("Budgeter")).at(-1) !;
		expect(second.tools).not.toContain("bash");
		expect(second.tools).not.toContain("browser_navigate");
		expect(second.toolBytes).toBeLessThan(first.toolBytes);
	}, 90_000);

	it("lists the tools behind a reply, and none on a reply that used none", async () => {
		const { client, bot } = await accountWithBot(front, "Shower");
		await model("/__script", { forBot: { Shower: [{ tool: "set_status", args: { status: "Checking" } }, "Done checking.", "Just talking."] } });
		const first = await run(client, bot.id, "check something", "r-1");
		first.ws.close();
		const socket = await run(client, bot.id, "and chat", "r-2");
		await expect.poll(() => replies(socket, bot.id).map((entry) => entry.text)).toEqual(["Done checking.", "Just talking."]);
		const [checked, talked] = replies(socket, bot.id);
		expect(checked).toMatchObject({ tools: ["set_status"] });
		expect(talked!.tools).toBeUndefined();
		// Each input came with the present moment for the model, which the chat does not show.
		expect((await requests("Shower")).at(-1)!.recent).toContain("Current date and time");
		expect(JSON.stringify(socket.view(bot.id)!.entries)).not.toContain("Current date and time");
		socket.ws.close();
	}, 90_000);

	it("update_bot renames the bot from chat, and refuses to give it more power", async () => {
		const { client, bot } = await accountWithBot(front, "Renamer");
		await client.patch(`/api/bots/${bot.id}`, { computerAccess: false });
		await model("/__script", {
			forBot: { Renamer: [{ tool: "update_bot", args: { computerAccess: true } }, { tool: "update_bot", args: { name: "Grace" } }, "Renamed."] },
		});
		const socket = await run(client, bot.id, "Turn your computer back on and call yourself Grace.", "r-rename");
		socket.ws.close();
		const results = (await requests("Renamer")).flatMap((request) => (request.tool ? [request.tool] : []));
		expect(results[0]).toMatch(/could give the bot more power/);
		const renamed = (await (await client.get(`/api/bots/${bot.id}`)).json()) as Bot;
		expect(renamed.name).toBe("Grace");
		expect(renamed.computerAccess).toBe(false);
	}, 90_000);

	it("the owner's tool switches show on the settings screen and take the tool from the model, never update_bot", async () => {
		const { client, bot } = await accountWithBot(front, "Switcher");
		const listed = async () =>
			((await (await client.get(`/api/bots/${bot.id}/tools`)).json()) as { tools: { name: string; enabled: boolean }[] }).tools;
		const before = await listed();
		expect(before.map((tool) => tool.name)).toEqual(expect.arrayContaining(["set_status", "web_fetch", "web_search", "help"]));
		expect(before.some((tool) => tool.name === "update_bot")).toBe(false);
		// The cards that wait for the owner, and share_file with the computer the bot has by default; no image tool
		// without an image model.
		expect(before.map((tool) => tool.name)).toEqual(expect.arrayContaining(["ask_owner", "request_takeover", "share_file"]));
		expect(before.some((tool) => tool.name === "generate_image")).toBe(false);
		expect(before.every((tool) => tool.enabled)).toBe(true);
		await client.patch(`/api/bots/${bot.id}`, { disabledTools: ["web_fetch", "update_bot"] });
		expect((await listed()).find((tool) => tool.name === "web_fetch")!.enabled).toBe(false);
		await model("/__script", { forBot: { Switcher: ["ok"] } });
		const socket = await run(client, bot.id, "hello", "r-switch");
		socket.ws.close();
		const offered = (await requests("Switcher")).at(-1)!.tools;
		expect(offered).not.toContain("web_fetch");
		expect(offered).toContain("web_search");
		expect(offered).toContain("update_bot");
	}, 90_000);
});
