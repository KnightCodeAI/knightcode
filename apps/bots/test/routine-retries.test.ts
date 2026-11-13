// A routine whose run fails is tried again after a pause, and paused after three failures in a row.
// In a file of its own: a bot left running by another test would take these tests' scripted model replies.
import { env, runDurableObjectAlarm } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import type { BotObject } from "../src/bot/bot-object.ts";
import { setModelsFactory } from "../src/bot/models.ts";
import { setRoutineClock } from "../src/routines/routines.ts";
import { fakeModels } from "./fake-model.ts";
import { signedInPrincipal } from "./helpers.ts";

afterEach(() => {
	setModelsFactory(undefined);
	setRoutineClock(undefined);
});

async function waitFor(check: () => Promise<boolean>, timeoutMs = 10_000): Promise<void> {
	const end = Date.now() + timeoutMs;
	while (!(await check())) {
		if (Date.now() > end) throw new Error("timed out");
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

it("retries a failed routine run after 1 minute, then 5, then pauses the routine and tells the owner", async () => {
	const owner = await signedInPrincipal();
	// Every answer fails, with an error no retry inside the run can fix.
	const models = fakeModels([{ error: "401 Unauthorized: invalid api key" }]);
	setModelsFactory(() => models);
	let now = Date.UTC(2026, 0, 5, 10, 0);
	setRoutineClock(() => now);
	const bot = env.BOT.get(env.BOT.idFromName("routine-retry-bot")) as DurableObjectStub<BotObject>;
	await bot.claim(owner, { provider: "fake", modelId: "fake-model" });
	const routine = await bot.createRoutine(owner, {
		name: "Morning digest",
		prompt: "Summarise the news.",
		triggers: [{ kind: "schedule", cron: "0 9 * * *", timeZone: "UTC" }],
		grant: { actions: [], targets: [], limits: {} },
	});
	const events = async () =>
		(await bot.history(owner)).entries.flatMap((entry) => (entry.kind === "event" && entry.text.includes("Morning digest") ? [entry.text] : []));

	await bot.routineFire(routine.id, now);
	await waitFor(async () => (await events()).some((text) => text.includes("Trying again in 1 minute")));
	expect((await bot.routineRuns(owner, routine.id)).length).toBe(1);

	// Not yet due: nothing happens.
	now += 30_000;
	await runDurableObjectAlarm(bot);
	expect((await bot.routineRuns(owner, routine.id)).length).toBe(1);

	now += 31_000;
	await runDurableObjectAlarm(bot);
	await waitFor(async () => (await events()).some((text) => text.includes("Trying again in 5 minutes")));
	expect((await bot.routineRuns(owner, routine.id)).map((run) => run.title)).toContain("Retry of Morning digest");

	now += 5 * 60_000 + 1_000;
	await runDurableObjectAlarm(bot);
	await waitFor(async () => (await events()).some((text) => text.includes("is paused")));
	expect((await events()).find((text) => text.includes("is paused"))).toMatch(/failed 3 times in a row \(401 Unauthorized: invalid api key\)/);
	expect((await bot.listRoutines(owner)).find((item) => item.id === routine.id)?.active).toBe(false);
	const inbox = await env.USER.get(env.USER.idFromName(owner.accountId)).inboxList();
	expect(inbox.some((item) => item.title === 'Routine "Morning digest" is paused after 3 failures')).toBe(true);

	// Activity shows the three runs as failed, not as done.
	expect((await bot.clientRuns(owner, {})).map((run) => run.status)).toEqual(["failed", "failed", "failed"]);

	// Paused: no more retries.
	now += 60 * 60_000;
	await runDurableObjectAlarm(bot);
	expect((await bot.routineRuns(owner, routine.id)).length).toBe(3);
});
