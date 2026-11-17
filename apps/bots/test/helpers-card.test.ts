// start_helper: the helper's answer comes back to the bot, and its card in the chat goes Running -> Completed with it.
import { env } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import type { BotObject } from "../src/bot/bot-object.ts";
import { setModelsFactory } from "../src/bot/models.ts";
import { fakeModels } from "./fake-model.ts";
import { signedInPrincipal } from "./helpers.ts";

afterEach(() => setModelsFactory(undefined));

it("runs a helper, returns its answer and shows its card completed", async () => {
	const owner = await signedInPrincipal();
	const models = fakeModels([
		{ toolCall: { name: "tool_search", args: { query: "helper" } } },
		{ toolCall: { name: "start_helper", args: { task: "Name the capital of Australia." } } },
		{ text: "Canberra." },
		{ text: "The helper says Canberra." },
		{ text: "[]" },
		{ text: "[]" },
	]);
	setModelsFactory(() => models);
	const bot = env.BOT.get(env.BOT.idFromName("helper-card-bot")) as DurableObjectStub<BotObject>;
	await bot.claim(owner, { provider: "fake", modelId: "fake-model" });
	await bot.submit(owner, "find it with a helper", "r-1");
	const helperCard = async () =>
		(await bot.history(owner)).entries.flatMap((entry) => (entry.kind === "card" && entry.card.type === "helper" ? [entry.card] : []))[0];
	for (let i = 0; i < 300 && (await helperCard())?.state !== "completed"; i++) await new Promise((resolve) => setTimeout(resolve, 20));
	expect(await helperCard()).toMatchObject({ type: "helper", title: "Name the capital of Australia.", state: "completed", result: "Canberra." });
}, 20_000);
