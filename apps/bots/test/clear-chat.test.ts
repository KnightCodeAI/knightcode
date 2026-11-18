// Clear chat: the transcript empties, waiting cards close, and the bot goes on in a new context.
// In a file of its own: a bot left running by another test would take these tests' scripted model replies.
import { env } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import type { BotObject } from "../src/bot/bot-object.ts";
import { setModelsFactory } from "../src/bot/models.ts";
import { fakeModels } from "./fake-model.ts";
import { signedInPrincipal } from "./helpers.ts";

afterEach(() => setModelsFactory(undefined));

async function waitFor(check: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
	const end = Date.now() + timeoutMs;
	while (!(await check())) {
		if (Date.now() > end) throw new Error("timed out");
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

it("starts the chat again: nothing older shows, the old question is closed, and the next answer stands alone", async () => {
	const owner = await signedInPrincipal();
	// One script for the whole test: a factory that built a new one each time would start it over.
	const models = fakeModels([
		{ toolCall: { name: "ask_owner", args: { question: "Tea or coffee?", choices: ["Tea", "Coffee"] } } },
		{ text: "Asked you." },
		{ text: "A fresh hello." },
	]);
	setModelsFactory(() => models);
	const bot = env.BOT.get(env.BOT.idFromName("clear-chat-bot")) as DurableObjectStub<BotObject>;
	const user = env.USER.get(env.USER.idFromName(owner.accountId));
	const texts = async () => (await bot.history(owner)).entries.flatMap((entry) => (entry.kind === "message" ? [entry.text] : [`card:${entry.kind === "card" ? entry.card.type : ""}`]));
	await bot.claim(owner, { provider: "fake", modelId: "fake-model" });
	await bot.submit(owner, "what should I drink", "r-1");
	await waitFor(async () => (await bot.history(owner)).entries.some((entry) => entry.kind === "card" && entry.card.type === "question"));
	// The words after the card only repeated it, so they are not shown.
	expect(await texts()).toEqual(["what should I drink", "card:question"]);
	expect((await user.inboxList()).some((item) => item.kind === "question")).toBe(true);
	await waitFor(async () => !(await bot.history(owner)).running);

	await bot.clearConversation(owner);
	expect(await texts()).toEqual([]);
	expect((await user.inboxList()).some((item) => item.kind === "question")).toBe(false);

	await bot.submit(owner, "hello again", "r-2");
	await waitFor(async () => (await texts()).includes("A fresh hello."));
	expect(await texts()).toEqual(["hello again", "A fresh hello."]);
});
