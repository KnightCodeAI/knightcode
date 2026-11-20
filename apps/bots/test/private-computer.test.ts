// A bot the owner gave a computer of its own: a second computer only that bot runs on, with its own screens, its own
// saved workspace and its own bill, next to the account's shared one.
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import type { BotObject } from "../src/bot/bot-object.ts";
import { type ComputerObject, fakeComputers, setComputerClock } from "../src/computer/computer-object.ts";
import { computerName, parseComputerName } from "../src/computer/identity.ts";
import { signedInPrincipal } from "./helpers.ts";

const MINUTE = 60_000;
let now = Date.now();
setComputerClock(() => now);

const computer = (name: string) => env.COMPUTER.get(env.COMPUTER.idFromName(name));

it("names the shared computer by the account and a bot's own by both", () => {
	expect(computerName("acct")).toBe("acct");
	expect(computerName("acct", "finley-1")).toBe("acct/bot/finley-1");
	expect(parseComputerName("acct")).toEqual({ accountId: "acct" });
	expect(parseComputerName("acct/bot/finley-1")).toEqual({ accountId: "acct", botId: "finley-1" });
});

it("gives a bot a computer only it can use, saved and billed apart from the shared one", async () => {
	now = Date.now();
	const owner = await signedInPrincipal();
	const user = env.USER.get(env.USER.idFromName(owner.accountId));
	await user.grantCredits(10_000, `grant-${crypto.randomUUID()}`);
	const botId = "private-computer-bot";
	const bot = env.BOT.get(env.BOT.idFromName(botId)) as DurableObjectStub<BotObject>;
	await bot.claim(owner, { provider: "fake", modelId: "fake-model" });
	expect(await bot.computerObjectName()).toBe(owner.accountId);

	expect((await bot.updateSettings(owner, { privateComputer: true })).privateComputer).toBe(true);
	const name = `${owner.accountId}/bot/${botId}`;
	expect(await bot.computerObjectName()).toBe(name);
	const own = computer(name);
	const shared = computer(owner.accountId);

	// Its own machine starts; the shared one stays asleep, and both bill the same account.
	const held = await own.acquire(botId, "run");
	if (!("leaseId" in held)) throw new Error("refused");
	expect(fakeComputers.get(name)!.running).toBe(true);
	expect(fakeComputers.get(owner.accountId)?.running ?? false).toBe(false);
	expect((await user.balance()).reserved).toBeGreaterThan(0);

	// No other bot gets in, by a hold or by a screen.
	await runInDurableObject(own, async (instance) => {
		const object = instance as unknown as ComputerObject;
		await expect(object.acquire("another-bot", "run")).rejects.toThrow("belongs to another bot");
		await expect(object.screenUrl(owner, "another-bot", "view")).rejects.toThrow("belongs to another bot");
	});

	// Its screen opens on its own computer only; the shared computer's screens do not open here.
	const token = (await own.screenUrl(owner, botId, "view")).url.split("/").pop()!;
	expect(await own.checkScreen(token)).toMatchObject({ botId, computer: name });
	expect(await shared.checkScreen(token)).toBeUndefined();
	const sharedToken = (await shared.screenUrl(owner, botId, "view")).url.split("/").pop()!;
	expect(await own.checkScreen(sharedToken)).toBeUndefined();

	// The spending limit stops it, as it stops the shared one.
	await runInDurableObject(user, (instance) => (instance as unknown as { setSpendingLimitDollars(limit: number): Promise<unknown> }).setSpendingLimitDollars(0));
	await bot.computerBudgetChanged();
	expect(await own.status()).toMatchObject({ state: "stopped", stoppedReason: "spending_limit" });
	await runInDurableObject(user, (instance) => (instance as unknown as { setSpendingLimitDollars(limit: null): Promise<unknown> }).setSpendingLimitDollars(null));

	// An idle sleep saves its workspace under the bot, apart from the shared computer's.
	const again = await own.acquire(botId, "run");
	if (!("leaseId" in again)) throw new Error("refused");
	await own.release(again.leaseId);
	now += 11 * MINUTE;
	await runDurableObjectAlarm(own);
	expect(await own.status()).toMatchObject({ state: "stopped", stoppedReason: "idle" });
	const saved = (await env.FILES.list({ prefix: `computers/${owner.accountId}/` })).objects.map((object) => object.key);
	expect(saved.length).toBeGreaterThan(0);
	expect(saved.every((key) => key.startsWith(`computers/${owner.accountId}/bots/${botId}/`))).toBe(true);

	// Switched off, the bot is back on the shared computer; its own keeps its files for the next time.
	expect((await bot.updateSettings(owner, { privateComputer: false })).privateComputer).toBeFalsy();
	expect(await bot.computerObjectName()).toBe(owner.accountId);

	// Deleted with the account, the bot takes its own computer with it, switched off or not.
	await bot.purge(owner);
	expect(fakeComputers.get(name)!.calls).toContain(`destroy:${name}`);
});
