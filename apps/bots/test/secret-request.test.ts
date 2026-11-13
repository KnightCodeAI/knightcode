// A bot asks for a credential: a protected card in the chat, the bot hears the answer (never the value), and a value
// given for one task is deleted when that task ends. In a file of its own: scripted model replies.
import { env } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import type { BotObject } from "../src/bot/bot-object.ts";
import { setModelsFactory } from "../src/bot/models.ts";
import { fakeModels } from "./fake-model.ts";
import { signedInPrincipal } from "./helpers.ts";

afterEach(() => setModelsFactory(undefined));

async function waitFor(check: () => Promise<boolean>, timeoutMs = 10_000): Promise<void> {
	const end = Date.now() + timeoutMs;
	while (!(await check())) {
		if (Date.now() > end) throw new Error("timed out");
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

it("shows a credential request as a card, resumes the bot on the answer, and forgets a one-task value when the task ends", async () => {
	const owner = await signedInPrincipal();
	const models = fakeModels([
		// As a model does: find the tool first (it is loaded through tool search), then call it.
		{ toolCall: { name: "tool_search", args: { query: "request_secret ask the owner to add a credential" } } },
		{ toolCall: { name: "request_secret", args: { name: "Billing API", origin: "https://api.example.com", kind: "api" } } },
		{ text: "Asked for the key." },
		{ text: "Thanks, using it now." },
	]);
	setModelsFactory(() => models);
	const bot = env.BOT.get(env.BOT.idFromName("secret-request-bot")) as DurableObjectStub<BotObject>;
	const user = env.USER.get(env.USER.idFromName(owner.accountId));
	await bot.claim(owner, { provider: "fake", modelId: "fake-model" });
	const said = (text: string) => async () => (await bot.history(owner)).entries.some((entry) => entry.kind === "message" && entry.text === text);

	await bot.submit(owner, "check the invoices", "r-secret");
	await waitFor(said("Asked for the key."));
	const card = (await bot.history(owner)).entries.find((entry) => entry.kind === "card" && entry.card.type === "secret-request")!;
	expect(card).toMatchObject({ card: { name: "Billing API", origin: "https://api.example.com", kind: "api", state: "open" } });
	expect((await user.inboxList()).some((item) => item.entryId === card.id)).toBe(true);
	await waitFor(async () => !(await bot.history(owner)).running);

	await bot.answerCard(owner, card.id, { type: "secret", value: "sk_live_one_task_only", once: true });
	// While the task goes on, the credential is there for the bot to use.
	expect((await user.vaultList()).some((item) => item.name === "Billing API")).toBe(true);
	await waitFor(said("Thanks, using it now."));
	expect((await bot.history(owner)).entries.find((entry) => entry.id === card.id)).toMatchObject({ card: { state: "once" } });
	expect((await user.inboxList()).some((item) => item.entryId === card.id)).toBe(false);
	// The note the bot got is not shown, and no value ever reaches the transcript.
	expect(JSON.stringify((await bot.history(owner)).entries)).not.toMatch(/card-answer|sk_live_one_task_only/);
	// The task is over: the credential is gone.
	await waitFor(async () => !(await user.vaultList()).some((item) => item.name === "Billing API"));
	// A second answer to the same card changes nothing.
	await bot.answerCard(owner, card.id, { type: "secret", value: "again" });
	expect((await user.vaultList()).some((item) => item.name === "Billing API")).toBe(false);
});
