// The board, against a real Postgres (skipped without BOTS_TEST_DATABASE_URL): the owner's tickets through the routes
// (made, handed to a bot, commented, moved, deleted), the bot a ticket is handed to hearing of it, and a bot's my_tickets
// tool listing, opening, creating for another bot and finishing a ticket.
import { boardTool } from "@knightcode/bots-core/board";
import { scopedDatabase } from "@knightcode/bots-db";
import { testServerUrl } from "@knightcode/bots-db/testing";
import type { Bot, Ticket } from "@knightcode/bots-protocol";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accountWithBot, type ApiHarness, openApiHarness, socketTicket, uiSocket } from "./support/api-harness.ts";

describe.skipIf(!testServerUrl)("board", () => {
	let harness: ApiHarness;
	let front = "";
	let pool: pg.Pool;

	beforeAll(async () => {
		harness = await openApiHarness();
		front = (await harness.start({ idleMs: 30_000 })).base;
		pool = new pg.Pool({ connectionString: harness.database.runtimeUrl, max: 2 });
	}, 180_000);

	afterAll(async () => {
		await pool?.end();
		await harness?.close();
	});

	const json = async <T>(response: Response) => {
		if (!response.ok) throw new Error(`${response.status} ${await response.text()}`);
		return (await response.json()) as T;
	};
	const models = () => harness.models.url.replace(/\/v1$/, "");
	const heard = async (bot: string) =>
		((await (await fetch(`${models()}/__requests`)).json()) as { requests: { bot?: string; user: string }[] }).requests
			.filter((request) => request.bot === bot)
			.map((request) => request.user);

	it("keeps the owner's tickets, hands one to a bot (which hears of it), and lets a bot work the board", async () => {
		await fetch(`${models()}/__script`, { method: "POST", body: JSON.stringify({ byBot: { Planner: "On it.", Runner: "On it." } }) });
		const { client, accountId, bot: planner } = await accountWithBot(front, "Planner");
		// Another tab with the board open: it hears each change, to read the board again.
		const tab = await uiSocket(front, await socketTicket(client));
		const boardEvents = () => tab.events.filter((event) => event.kind === "board").length;
		const runner = await json<Bot>(await client.post("/api/bots", { name: "Runner" }));
		const first = await json<Ticket>(await client.post("/api/board/tickets", { title: "Draft the launch post", description: "Two paragraphs.", assigneeBotId: planner.id }));
		expect(first).toMatchObject({ ref: "T-1", status: "todo", assigneeBotId: planner.id, createdBy: { kind: "owner" } });
		// The bot it was handed to starts on it.
		await expect.poll(async () => (await heard("Planner")).some((text) => text.includes('The owner assigned you ticket T-1 on the board: "Draft the launch post".')), { timeout: 30_000 }).toBe(true);
		const second = await json<Ticket>(await client.post("/api/board/tickets", { title: "Book the venue" }));
		expect(second).toMatchObject({ ref: "T-2" });
		expect(second).not.toHaveProperty("assigneeBotId");
		await expect.poll(boardEvents, { timeout: 10_000 }).toBeGreaterThanOrEqual(2);
		const before = boardEvents();
		const commented = await json<Ticket>(await client.post(`/api/board/tickets/${second.id}/comments`, { text: "Anywhere central." }));
		await expect.poll(boardEvents, { timeout: 10_000 }).toBeGreaterThan(before);
		tab.ws.close();
		expect(commented.comments).toEqual([expect.objectContaining({ author: { kind: "owner" }, text: "Anywhere central." })]);
		const moved = await json<Ticket>(await client.patch(`/api/board/tickets/${second.id}`, { status: "blocked" }));
		expect(moved.status).toBe("blocked");
		// A bot of another account cannot be handed a ticket.
		const stranger = await accountWithBot(front, "Stranger");
		expect((await client.patch(`/api/board/tickets/${second.id}`, { assigneeBotId: stranger.bot.id })).status).toBe(404);
		expect((await client.patch("/api/board/tickets/T-99", { status: "done" })).status).toBe(404);

		// The bot's own tool: its tickets, one opened, a new one for another bot (which hears of it), and its own finished.
		const db = scopedDatabase(pool);
		const handed: string[] = [];
		const tool = boardTool({
			database: db,
			accountId,
			botId: planner.id,
			bots: async () => [planner, runner].map((bot) => ({ id: bot.id, name: bot.name })),
			assigned: async (ticket, to) => void handed.push(`${ticket.ref}:${to}`),
		});
		const run = async (args: Record<string, unknown>) =>
			((await tool.execute(args as never, undefined as never, undefined as never)) as { output: { text: string }[] }).output[0]!.text;
		expect(await run({ action: "list" })).toBe("T-1 [To do] Draft the launch post (yours)");
		expect(await run({ action: "list", scope: "all" })).toBe("T-1 [To do] Draft the launch post (yours)\nT-2 [Blocked] Book the venue (nobody)");
		expect(await run({ action: "open", ref: "t2" })).toBe("T-2 [Blocked] Book the venue (nobody)\nComments:\n- Owner: Anywhere central.");
		expect(await run({ action: "create", title: "Check the photos", assignee: "Runner" })).toBe("Created T-3, assigned to Runner.");
		expect(handed).toEqual([`T-3:${runner.id}`]);
		expect(await run({ action: "update", ref: "T-1", status: "done", result: "Posted to the blog.", comment: "Kept it short." })).toBe("Updated: T-1 [Done] Draft the launch post (yours).");
		expect(await run({ action: "update", ref: "T-1", assignee: "Nobody-in-particular" })).toMatch(/There is no bot named/);
		const board = await json<{ tickets: Ticket[] }>(await client.get("/api/board"));
		expect(board.tickets.map((ticket) => [ticket.ref, ticket.status, ticket.result ?? null])).toEqual([
			["T-1", "done", "Posted to the blog."],
			["T-2", "blocked", null],
			["T-3", "todo", null],
		]);
		expect(board.tickets[0]!.comments).toEqual([expect.objectContaining({ author: { kind: "bot", botId: planner.id }, text: "Kept it short." })]);
		expect(board.tickets[2]!.createdBy).toEqual({ kind: "bot", botId: planner.id });
		expect((await client.delete(`/api/board/tickets/${second.id}`)).status).toBe(200);
		expect((await json<{ tickets: Ticket[] }>(await client.get("/api/board"))).tickets.map((ticket) => ticket.ref)).toEqual(["T-1", "T-3"]);
	}, 60_000);
	it("wakes a ticket's bot only once what it waits on is done, and hands ready tickets to free bots, high priority first", async () => {
		await fetch(`${models()}/__script`, { method: "POST", body: JSON.stringify({ byBot: { Builder: "On it.", Helper: "On it." } }) });
		const { client } = await accountWithBot(front, "Builder");
		const helper = await json<Bot>(await client.post("/api/bots", { name: "Helper" }));
		const bots = (await json<{ bots: Bot[] }>(await client.post("/api/bots/query", {}))).bots;
		const builder = bots.find((bot) => bot.name === "Builder")!;
		const design = await json<Ticket>(await client.post("/api/board/tickets", { title: "Design the page" }));
		const build = await json<Ticket>(await client.post("/api/board/tickets", { title: "Build the page", assigneeBotId: builder.id, waitsOn: [design.ref], priority: "high" }));
		expect(build).toMatchObject({ waitsOn: [design.ref], priority: "high" });
		// Waiting on T-1: Builder is not told yet.
		await new Promise((resolve) => setTimeout(resolve, 1500));
		expect((await heard("Builder")).some((text) => text.includes("Build the page"))).toBe(false);
		// A loop is refused.
		expect((await client.patch(`/api/board/tickets/${design.id}`, { waitsOn: [build.ref] })).status).toBe(400);
		// T-1 done: Builder hears of T-2, told it waited on T-1.
		await json<Ticket>(await client.patch(`/api/board/tickets/${design.id}`, { status: "done", result: "Mockups in Figma." }));
		await expect
			.poll(async () => (await heard("Builder")).find((text) => text.includes('ticket T-2 on the board: "Build the page" (high priority)')), { timeout: 30_000 })
			.toMatch(/It waited on T-1, which are done/);

		// Hand out: Helper is free; of two ready tickets with nobody on them, the high one goes first.
		const low = await json<Ticket>(await client.post("/api/board/tickets", { title: "Tidy the footer", priority: "low" }));
		const high = await json<Ticket>(await client.post("/api/board/tickets", { title: "Fix the checkout bug", priority: "high" }));
		expect((await client.put("/api/board/dispatch", { botIds: [helper.id] })).status).toBe(200);
		const board = async () => json<{ tickets: Ticket[]; dispatch?: string[] }>(await client.get("/api/board"));
		expect((await board()).dispatch).toEqual([helper.id]);
		await expect.poll(async () => (await board()).tickets.find((ticket) => ticket.id === high.id)?.assigneeBotId, { timeout: 15_000 }).toBe(helper.id);
		expect((await board()).tickets.find((ticket) => ticket.id === low.id)?.assigneeBotId).toBeUndefined();
		await expect.poll(async () => (await heard("Helper")).some((text) => text.includes('The board assigned you ticket') && text.includes("Fix the checkout bug")), { timeout: 30_000 }).toBe(true);
		// Helper finishes it: the next ready ticket goes to it.
		await json<Ticket>(await client.patch(`/api/board/tickets/${high.id}`, { status: "done" }));
		await expect.poll(async () => (await board()).tickets.find((ticket) => ticket.id === low.id)?.assigneeBotId, { timeout: 30_000 }).toBe(helper.id);
	}, 90_000);
});
