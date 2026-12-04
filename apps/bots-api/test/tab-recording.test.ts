// A video of the bot's tab on Node, against a real Postgres (skipped without BOTS_TEST_DATABASE_URL), the fake model and
// the fake computer: the bot starts it (the bot says so to the owner's views), stops it and the video is posted in the
// chat as its own message; a run that ends while it records posts it too; and the owner's Stop ends one from the app.
// Also the owner pointing at a spot on the bot's screen: the element there on its page, or why there is none.
import { FakeComputerProvider } from "@knightcode/bots-adapters/testing";
import { grantCredits } from "@knightcode/bots-core/billing";
import { scopedDatabase } from "@knightcode/bots-db";
import { testServerUrl } from "@knightcode/bots-db/testing";
import type { Bot, Entry } from "@knightcode/bots-protocol";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accountWithBot, type ApiHarness, type Browser, openApiHarness, socketTicket, uiSocket } from "./support/api-harness.ts";

describe.skipIf(!testServerUrl)("tab recording", () => {
	let harness: ApiHarness;
	let front = "";
	let pool: pg.Pool;
	const fakes = new Map<string, FakeComputerProvider>();
	const fakeOf = (computer: string) => {
		const fake = fakes.get(computer) ?? new FakeComputerProvider();
		fakes.set(computer, fake);
		return fake;
	};

	beforeAll(async () => {
		harness = await openApiHarness();
		front = (await harness.start({ idleMs: 30_000, computerProvider: fakeOf })).base;
		pool = new pg.Pool({ connectionString: harness.database.runtimeUrl, max: 2 });
	}, 180_000);

	afterAll(async () => {
		await pool?.end();
		await harness?.close();
	});

	const models = () => harness.models.url.replace(/\/v1$/, "");
	const script = (body: unknown) => fetch(`${models()}/__script`, { method: "POST", body: JSON.stringify(body) });
	const results = async (bot: string) =>
		((await (await fetch(`${models()}/__requests`)).json()) as { requests: { bot?: string; tool?: string }[] }).requests
			.filter((request) => request.bot === bot && request.tool)
			.map((request) => request.tool!);
	const ready = async (name: string) => {
		const made = await accountWithBot(front, name);
		await scopedDatabase(pool).account(made.accountId, (sql) => grantCredits(sql, made.accountId, 1_000, `grant-${crypto.randomUUID()}`));
		const socket = await uiSocket(front, await socketTicket(made.client));
		socket.send({ type: "subscribe", botId: made.bot.id });
		await expect.poll(() => socket.view(made.bot.id), { timeout: 10_000 }).toBeDefined();
		return { ...made, socket };
	};
	const botOf = async (client: Browser, id: string) => (await (await client.get(`/api/bots/${id}`)).json()) as Bot;
	const videos = (entries: readonly Entry[]) =>
		entries.flatMap((entry) =>
			entry.kind === "message" && entry.attachments?.some((file) => file.mime === "video/mp4")
				? [{ text: entry.text, name: entry.attachments.find((file) => file.mime === "video/mp4")!.name }]
				: [],
		);

	it("records the tab, shows it on the bot, and posts the video in the chat when it stops", async () => {
		const { client, bot, socket } = await ready("Recorder");
		await script({
			forBot: {
				Recorder: [
					{ tool: "browser_navigate", args: { url: "https://shop.example/" } },
					{ tool: "tool_search", args: { query: "browser_page record" } },
					{ tool: "browser_page", args: { action: "record" } },
					{ delay: 1_500, tool: "browser_act", args: { ref: "page", do: "scroll", text: "down" } },
					{ tool: "browser_page", args: { action: "stop_recording" } },
					"Here's the video of how it's done.",
				],
			},
		});
		socket.send({ type: "submit", botId: bot.id, text: "record yourself scrolling the shop page", requestId: "r-rec" });
		// While it records, the bot says so to the owner's views.
		await expect.poll(async () => (await botOf(client, bot.id)).recordingSince, { timeout: 30_000 }).toBeGreaterThan(0);
		await expect.poll(() => socket.messages(bot.id).at(-1), { timeout: 30_000 }).toBe("assistant: Here's the video of how it's done.");
		expect((await botOf(client, bot.id)).recordingSince).toBeUndefined();
		const [video] = videos(socket.view(bot.id)!.entries);
		expect(video).toMatchObject({ text: expect.stringMatching(/^Recording of my browser tab \(0:0\d\)\.$/), name: expect.stringMatching(/^Tab recording \(\d s\)\.mp4$/) });
		expect((await results("Recorder")).some((text) => /The recording \(0:0\d\) is in the chat as Tab recording/.test(text))).toBe(true);
		socket.ws.close();
	}, 90_000);

	it("posts a video still running when the run ends, and stops one when the owner asks", async () => {
		const { client, bot, socket } = await ready("Forgetful");
		await script({
			forBot: {
				Forgetful: [
					{ tool: "browser_navigate", args: { url: "https://shop.example/" } },
					{ tool: "tool_search", args: { query: "browser_page record" } },
					{ tool: "browser_page", args: { action: "record" } },
					"Done looking.",
					{ tool: "browser_page", args: { action: "record" } },
					{ delay: 4_000, text: "Still going." },
				],
			},
		});
		socket.send({ type: "submit", botId: bot.id, text: "look at the shop on your screen", requestId: "r-a" });
		await expect.poll(() => socket.messages(bot.id).at(-1), { timeout: 30_000 }).toBe("assistant: Done looking.");
		// The run ended while it recorded: the video is in the chat, and the bot records no more.
		await expect.poll(() => videos(socket.view(bot.id)!.entries).length, { timeout: 15_000 }).toBe(1);
		await expect.poll(async () => (await botOf(client, bot.id)).recordingSince, { timeout: 10_000 }).toBeUndefined();

		// The owner's Stop, while the bot works: the video is posted at once.
		socket.send({ type: "submit", botId: bot.id, text: "record again", requestId: "r-b" });
		await expect.poll(async () => (await botOf(client, bot.id)).recordingSince, { timeout: 30_000 }).toBeGreaterThan(0);
		expect((await client.post(`/api/bots/${bot.id}/recording/stop`, {})).status).toBe(200);
		expect(videos(socket.view(bot.id)!.entries).length).toBeGreaterThanOrEqual(1);
		await expect.poll(() => videos(socket.view(bot.id)!.entries).length, { timeout: 10_000 }).toBe(2);
		expect((await botOf(client, bot.id)).recordingSince).toBeUndefined();
		// Its reply is dated from when its request began, before the video was posted.
		await expect.poll(() => socket.messages(bot.id), { timeout: 30_000 }).toContain("assistant: Still going.");
		// Stopping when nothing records changes nothing.
		expect((await client.post(`/api/bots/${bot.id}/recording/stop`, {})).status).toBe(200);
		expect(videos(socket.view(bot.id)!.entries).length).toBe(2);
		socket.ws.close();
	}, 120_000);

	it("finds the element at a spot the owner points at on the bot's screen", async () => {
		const { client, bot, socket } = await ready("Pointee");
		const point = async (x: number, y: number) => {
			const response = await client.post(`/api/bots/${bot.id}/computer/point`, { x, y });
			return { status: response.status, body: (await response.json()) as Record<string, unknown> };
		};
		expect(await point(0.2, 0.4)).toEqual({
			status: 200,
			body: expect.objectContaining({ element: { ref: "7", role: "button", name: "Checkout", selector: "#checkout", text: "Checkout" } }),
		});
		expect(await point(0.9, 0.4)).toEqual({ status: 200, body: expect.objectContaining({ reason: expect.stringContaining("not on the page") }) });
		expect((await point(1.5, 0.4)).status).toBe(400);
		// Another account's bot is not the owner's to point at.
		const other = await accountWithBot(front, "Stranger");
		expect((await other.client.post(`/api/bots/${bot.id}/computer/point`, { x: 0.2, y: 0.2 })).status).toBe(404);
		socket.ws.close();
	}, 60_000);
});
