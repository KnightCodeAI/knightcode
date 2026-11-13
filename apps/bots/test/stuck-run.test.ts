// A run that sits still: the owner is told first, then the run is stopped.
// In a file of its own: scripted model replies.
import { env, runDurableObjectAlarm } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import { type BotObject, setStuckLimits } from "../src/bot/bot-object.ts";
import { setModelsFactory } from "../src/bot/models.ts";
import { fakeModels } from "./fake-model.ts";
import { signedInPrincipal } from "./helpers.ts";

afterEach(() => {
	setModelsFactory(undefined);
	setStuckLimits(undefined);
});

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

it("tells the owner about a run with no progress, then stops it", async () => {
	const owner = await signedInPrincipal();
	// A model that takes far longer to answer than the limits allow.
	const models = fakeModels([{ text: "finally", delayMs: 8_000 }]);
	setModelsFactory(() => models);
	setStuckLimits({ remindMs: 300, stopMs: 900 });
	const bot = env.BOT.get(env.BOT.idFromName("stuck-run-bot")) as DurableObjectStub<BotObject>;
	await bot.claim(owner, { provider: "fake", modelId: "fake-model" });
	await bot.updateSettings(owner, { name: "Scout" });
	const events = async () => (await bot.history(owner)).entries.flatMap((entry) => (entry.kind === "event" ? [entry.text] : []));

	await bot.submit(owner, "do the thing", "r-stuck");
	// The first look starts the count; nothing is said yet.
	await runDurableObjectAlarm(bot);
	expect(await events()).toEqual([]);
	await pause(400);
	await runDurableObjectAlarm(bot);
	expect(await events()).toEqual(["Scout has made no progress for 1 minute. It is stopped at 1 minute; you can stop it now."]);
	// The reminder is said once.
	await runDurableObjectAlarm(bot);
	expect(await events()).toHaveLength(1);
	await pause(600);
	await runDurableObjectAlarm(bot);
	const all = await events();
	expect(all[1]).toBe("Stopped: Scout made no progress for 1 minute. Send a message to carry on.");
	const end = Date.now() + 5_000;
	while ((await bot.history(owner)).running && Date.now() < end) await pause(50);
	expect((await bot.history(owner)).running).toBe(false);
});
