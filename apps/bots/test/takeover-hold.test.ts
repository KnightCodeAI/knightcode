// While a bot waits for the owner to take over its screen (a sign-in, a code), the computer is held awake; answering
// the request lets it go. In a file of its own: scripted model replies.
import { env, runInDurableObject } from "cloudflare:test";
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

it("holds the computer awake while a takeover request is open, and lets go when the owner answers", async () => {
	const owner = await signedInPrincipal();
	const models = fakeModels([{ toolCall: { name: "request_takeover", args: { reason: "Sign in to example.com" } } }, { text: "Waiting for you." }, { text: "Carried on." }]);
	setModelsFactory(() => models);
	const bot = env.BOT.get(env.BOT.idFromName("takeover-hold-bot")) as DurableObjectStub<BotObject>;
	await bot.claim(owner, { provider: "fake", modelId: "fake-model" });
	// Computer time is paid for: the account has some.
	await env.USER.get(env.USER.idFromName(owner.accountId)).grantCredits(1_000, `grant-${crypto.randomUUID()}`);
	const computer = env.COMPUTER.get(env.COMPUTER.idFromName(owner.accountId));
	const leases = () =>
		runInDurableObject(computer, (_instance, state) => state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM leases WHERE bot_id = ?", "takeover-hold-bot").one().n);

	await bot.submit(owner, "sign me in", "r-hold");
	await waitFor(async () => (await bot.history(owner)).entries.some((entry) => entry.kind === "message" && entry.text === "Waiting for you."));
	// The run is over, yet the computer is still held for the owner.
	await waitFor(async () => !(await bot.history(owner)).running);
	expect(await leases()).toBe(1);

	const card = (await bot.history(owner)).entries.find((entry) => entry.kind === "card" && entry.card.type === "takeover")!;
	await bot.answerOwnerCard(owner, card.id, "skip");
	await waitFor(async () => (await leases()) === 0);
});
