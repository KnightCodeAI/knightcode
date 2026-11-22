// Cards that wait for the owner on Node (node-runtime.md section 11.17), against a real Postgres (skipped without
// BOTS_TEST_DATABASE_URL) and the fake model server: a bot asks (ask_owner, request_takeover), the owner answers from
// the socket of either process or by typing a reply, and the bot goes on. From the Worker's cards.test.ts, case by case;
// its object calls became socket frames and the inbox route. The takeover's computer hold is in computers.test.ts.
import { testServerUrl } from "@knightcode/bots-db/testing";
import type { InboxItem } from "@knightcode/bots-protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accountWithBot, type ApiHarness, type Browser, openApiHarness, socketTicket, uiSocket } from "./support/api-harness.ts";

describe.skipIf(!testServerUrl)("cards", () => {
	let harness: ApiHarness;
	let front = "";
	let other = "";

	beforeAll(async () => {
		harness = await openApiHarness();
		front = (await harness.start({ idleMs: 30_000 })).base;
		other = (await harness.start({ idleMs: 30_000 })).base;
	}, 180_000);

	afterAll(async () => {
		await harness?.close();
	});

	const script = (bot: string, replies: unknown[]) =>
		fetch(`${harness.models.url.replace(/\/v1$/, "")}/__script`, { method: "POST", body: JSON.stringify({ forBot: { [bot]: replies } }) });
	const inbox = async (client: Browser) => ((await (await client.get("/api/inbox")).json()) as { items: InboxItem[] }).items.filter((item) => !item.done);
	/** A bot asked `text`, with its socket on `base`, to the card its run stops for. */
	const asked = async (name: string, scripted: unknown[], text: string, type: "question" | "takeover") => {
		const made = await accountWithBot(front, name);
		await script(name, scripted);
		const socket = await uiSocket(front, await socketTicket(made.client));
		socket.send({ type: "subscribe", botId: made.bot.id });
		await expect.poll(() => socket.view(made.bot.id), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId: made.bot.id, text, requestId: `r-${name}` });
		const card = () => socket.view(made.bot.id)?.entries.find((entry) => entry.kind === "card" && entry.card.type === type);
		await expect.poll(card, { timeout: 30_000 }).toBeDefined();
		await expect.poll(() => socket.view(made.bot.id)?.running, { timeout: 30_000 }).toBe(false);
		const replies = () => socket.messages(made.bot.id).filter((line) => line.startsWith("assistant: "));
		return { ...made, socket, card: () => card()!, replies };
	};
	/** The owner's answer to a card, from a socket on `base`. */
	const answer = async (client: Browser, base: string, botId: string, entryId: string, value: string) => {
		const socket = await uiSocket(base, await socketTicket(client));
		socket.send({ type: "answer", botId, entryId, requestId: crypto.randomUUID(), value });
		await new Promise((resolve) => setTimeout(resolve, 300));
		socket.ws.close();
	};

	it("a takeover request waits for the owner, and their answer resumes the bot without a visible message", async () => {
		const bot = await asked("Taker", [{ tool: "request_takeover", args: { reason: "Sign in to example.com" } }, "Waiting for you.", "Went on without it."], "sign me in", "takeover");
		const card = bot.card();
		expect(card).toMatchObject({ card: { reason: "Sign in to example.com", state: "requested" } });
		// The words after the card only repeat it and are dropped: the card is what the owner sees.
		expect(bot.replies()).toEqual([]);
		expect((await inbox(bot.client)).some((item) => item.kind === "takeover" && item.entryId === card.id)).toBe(true);

		// Answered from the other process's socket.
		await answer(bot.client, other, bot.bot.id, card.id, "skip");
		await expect.poll(bot.replies, { timeout: 30_000 }).toEqual(["assistant: Went on without it."]);
		expect(bot.card()).toMatchObject({ card: { state: "skipped" } });
		expect(bot.socket.messages(bot.bot.id).some((line) => line.includes("card-answer"))).toBe(false);
		expect((await inbox(bot.client)).some((item) => item.entryId === card.id)).toBe(false);

		// A skipped card takes no second answer.
		await answer(bot.client, front, bot.bot.id, card.id, "done");
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		expect(bot.replies()).toEqual(["assistant: Went on without it."]);
		expect(bot.card()).toMatchObject({ card: { state: "skipped" } });
		bot.socket.ws.close();
	}, 90_000);

	it("a question card shows the owner's answer and the bot goes on with it", async () => {
		const bot = await asked("Planner", [{ tool: "ask_owner", args: { question: "Which city?", choices: ["Paris", "Rome"] } }, "Asked.", "Rome it is."], "plan a trip", "question");
		expect(bot.card()).toMatchObject({ card: { question: "Which city?", choices: ["Paris", "Rome"], allowOther: true } });
		expect((await inbox(bot.client)).some((item) => item.kind === "question" && item.entryId === bot.card().id)).toBe(true);
		await answer(bot.client, front, bot.bot.id, bot.card().id, "Rome");
		await expect.poll(bot.replies, { timeout: 30_000 }).toEqual(["assistant: Rome it is."]);
		expect(bot.card()).toMatchObject({ card: { answer: "Rome" } });
		expect(bot.socket.messages(bot.bot.id).some((line) => line.includes("card-answer"))).toBe(false);
		expect(await inbox(bot.client)).toEqual([]);
		bot.socket.ws.close();
	}, 90_000);

	it("a typed reply answers a question that is still open, and it leaves the inbox", async () => {
		const bot = await asked("Mailer", [{ tool: "ask_owner", args: { question: "What address should I use?", choices: [] } }, "Asked for the address.", "Using it."], "email me a note", "question");
		expect((await inbox(bot.client)).some((item) => item.entryId === bot.card().id)).toBe(true);
		bot.socket.send({ type: "submit", botId: bot.bot.id, text: "Use a@b.c", requestId: "r-typed-2" });
		await expect.poll(() => bot.card(), { timeout: 10_000 }).toMatchObject({ card: { answer: "Use a@b.c" } });
		expect((await inbox(bot.client)).some((item) => item.entryId === bot.card().id)).toBe(false);
		await expect.poll(bot.replies, { timeout: 30_000 }).toContain("assistant: Using it.");
		bot.socket.ws.close();
	}, 90_000);
});
