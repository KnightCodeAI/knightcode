// "Show tools used": a reply carries the tools its run called since the owner's message, for the screen to list.
import { env } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import type { BotObject } from "../src/bot/bot-object.ts";
import { setModelsFactory } from "../src/bot/models.ts";
import { fakeModels } from "./fake-model.ts";
import { signedInPrincipal } from "./helpers.ts";

afterEach(() => setModelsFactory(undefined));

it("lists the tools behind a reply, and none on a reply that used none", async () => {
	const owner = await signedInPrincipal();
	const models = fakeModels([
		{ toolCall: { name: "set_status", args: { text: "Checking" } } },
		{ text: "Done checking." },
		{ text: "[]" },
		{ text: "Just talking." },
		{ text: "[]" },
	]);
	setModelsFactory(() => models);
	const bot = env.BOT.get(env.BOT.idFromName("show-tools-bot")) as DurableObjectStub<BotObject>;
	await bot.claim(owner, { provider: "fake", modelId: "fake-model" });
	const replies = async () =>
		(await bot.history(owner)).entries.flatMap((entry) => (entry.kind === "message" && entry.role === "assistant" ? [entry] : []));
	const until = async (text: string) => {
		for (let i = 0; i < 300 && !(await replies()).some((entry) => entry.text === text); i++) await new Promise((resolve) => setTimeout(resolve, 20));
	};
	await bot.submit(owner, "check something", "r-1");
	await until("Done checking.");
	await bot.submit(owner, "and chat", "r-2");
	await until("Just talking.");
	const [first, second] = await replies();
	expect(first).toMatchObject({ text: "Done checking.", tools: ["set_status"] });
	expect(second!.text).toBe("Just talking.");
	expect(second!.tools).toBeUndefined();
}, 20_000);
