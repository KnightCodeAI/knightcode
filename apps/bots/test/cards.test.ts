// apps/bots/test/cards.test.ts
// Cards that wait for the owner: a bot asks (ask_owner, request_takeover), the owner answers, the bot goes on.
// In a file of its own: a bot left running by another test would take these tests' scripted model replies.
import { env } from "cloudflare:test";
import { afterEach, beforeAll, expect, it } from "vitest";
import type { Principal } from "../src/auth/session.ts";
import type { BotObject } from "../src/bot/bot-object.ts";
import { setModelsFactory } from "../src/bot/models.ts";
import { fakeModels } from "./fake-model.ts";
import { signedInPrincipal } from "./helpers.ts";

let owner: Principal;
beforeAll(async () => {
	owner = await signedInPrincipal();
});
afterEach(() => setModelsFactory(undefined));

const bot = (id: string) => env.BOT.get(env.BOT.idFromName(id)) as DurableObjectStub<BotObject>;
const user = () => env.USER.get(env.USER.idFromName(owner.accountId));

async function waitFor(check: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
	const end = Date.now() + timeoutMs;
	while (!(await check())) {
		if (Date.now() > end) throw new Error("timed out");
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

async function cardOf(id: string, type: string) {
	return (await bot(id).history(owner)).entries.find((entry) => entry.kind === "card" && entry.card.type === type);
}
const said = (id: string, text: string) => async () =>
	(await bot(id).history(owner)).entries.some((entry) => entry.kind === "message" && entry.text === text);
const hidden = async (id: string) =>
	(await bot(id).history(owner)).entries.some((entry) => entry.kind === "message" && entry.text.includes("card-answer"));

it("a takeover request waits for the owner, and their answer resumes the bot without a visible message", async () => {
	const models = fakeModels([
		{ toolCall: { name: "request_takeover", args: { reason: "Sign in to example.com" } } },
		{ text: "Waiting for you." },
		{ text: "Went on without it." },
	]);
	setModelsFactory(() => models);
	await bot("cards-take").claim(owner, { provider: "fake", modelId: "fake-model" });
	await bot("cards-take").submit(owner, "sign me in", "r-take");
	// The words after the card only repeat it and are dropped: the card is what the owner sees.
	await waitFor(async () => (await cardOf("cards-take", "takeover")) !== undefined);
	const card = await cardOf("cards-take", "takeover");
	expect(card).toMatchObject({ card: { reason: "Sign in to example.com", state: "requested" } });
	expect((await user().inboxList()).some((item) => item.kind === "takeover" && item.entryId === card!.id)).toBe(true);

	await bot("cards-take").answerOwnerCard(owner, card!.id, "skip");
	await waitFor(said("cards-take", "Went on without it."));
	expect(await cardOf("cards-take", "takeover")).toMatchObject({ card: { state: "skipped" } });
	expect(await hidden("cards-take")).toBe(false);
	expect((await user().inboxList()).some((item) => item.entryId === card!.id)).toBe(false);

	// A released card takes no second answer.
	await bot("cards-take").answerOwnerCard(owner, card!.id, "done");
	const replies = (await bot("cards-take").history(owner)).entries.filter((entry) => entry.kind === "message" && entry.role === "assistant");
	expect(replies).toHaveLength(1);
});

it("a question card shows the owner's answer and the bot goes on with it", async () => {
	const models = fakeModels([
		{ toolCall: { name: "ask_owner", args: { question: "Which city?", choices: ["Paris", "Rome"] } } },
		{ text: "Asked." },
		{ text: "Rome it is." },
	]);
	setModelsFactory(() => models);
	await bot("cards-ask").claim(owner, { provider: "fake", modelId: "fake-model" });
	await bot("cards-ask").submit(owner, "plan a trip", "r-ask");
	await waitFor(async () => (await cardOf("cards-ask", "question")) !== undefined);
	const card = await cardOf("cards-ask", "question");
	expect(card).toMatchObject({ card: { question: "Which city?", choices: ["Paris", "Rome"], allowOther: true } });

	await bot("cards-ask").answerOwnerCard(owner, card!.id, "Rome");
	await waitFor(said("cards-ask", "Rome it is."));
	expect(await cardOf("cards-ask", "question")).toMatchObject({ card: { answer: "Rome" } });
	expect(await hidden("cards-ask")).toBe(false);
});

it("a typed reply answers a question that is still open, and it leaves the inbox", async () => {
	const models = fakeModels([
		{ toolCall: { name: "ask_owner", args: { question: "What address should I use?", choices: [] } } },
		{ text: "Asked for the address." },
		{ text: "Using it." },
	]);
	setModelsFactory(() => models);
	await bot("cards-typed").claim(owner, { provider: "fake", modelId: "fake-model" });
	await bot("cards-typed").submit(owner, "email me a note", "r-typed-1");
	await waitFor(async () => (await cardOf("cards-typed", "question")) !== undefined);
	const card = await cardOf("cards-typed", "question");
	expect((await user().inboxList()).some((item) => item.entryId === card!.id)).toBe(true);
	await bot("cards-typed").submit(owner, "Use a@b.c", "r-typed-2");
	expect(await cardOf("cards-typed", "question")).toMatchObject({ card: { answer: "Use a@b.c" } });
	expect((await user().inboxList()).some((item) => item.entryId === card!.id)).toBe(false);
});

it("a reply carries the provider's response id, for Copy request ID", async () => {
	const models = fakeModels([{ text: "Hello there.", responseId: "resp_abc123" }]);
	setModelsFactory(() => models);
	await bot("cards-rid").claim(owner, { provider: "fake", modelId: "fake-model" });
	await bot("cards-rid").submit(owner, "hi", "r-rid");
	await waitFor(said("cards-rid", "Hello there."));
	const reply = (await bot("cards-rid").history(owner)).entries.find((entry) => entry.kind === "message" && entry.role === "assistant");
	expect(reply).toMatchObject({ requestId: "resp_abc123" });
});
