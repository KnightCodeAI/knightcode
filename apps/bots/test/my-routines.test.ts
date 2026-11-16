// A bot manages its own routines (my_routines) but never the owner's; a save from an old copy of a routine is refused;
// schedules stay on the wall clock across daylight-saving changes.
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import type { BotObject } from "../src/bot/bot-object.ts";
import { setModelsFactory } from "../src/bot/models.ts";
import { nextFire } from "../src/routines/schedule.ts";
import { fakeModels } from "./fake-model.ts";
import { signedInPrincipal } from "./helpers.ts";

afterEach(() => setModelsFactory(undefined));

const noGrant = { actions: [], targets: [], limits: {} };

it("schedules, changes and cancels its own routines, and leaves the owner's alone", async () => {
	const owner = await signedInPrincipal();
	const models = fakeModels([{ text: "ok" }]);
	setModelsFactory(() => models);
	const bot = env.BOT.get(env.BOT.idFromName("my-routines-bot")) as DurableObjectStub<BotObject>;
	await bot.claim(owner, { provider: "fake", modelId: "fake-model" });
	const owners = await bot.createRoutine(owner, { name: "Owner digest", prompt: "Digest.", triggers: [{ kind: "schedule", cron: "0 9 * * 5", timeZone: "UTC" }], grant: noGrant });

	const result = await runInDurableObject(bot, async (instance) => {
		const object = instance as unknown as BotObject;
		const run = async (args: Record<string, unknown>) => {
			const tool = object.tools().find((candidate) => candidate.name === "my_routines")!;
			const out = (await tool.execute(args as never, undefined as never, undefined as never)) as { output: { text: string }[]; isError?: boolean };
			return `${out.isError ? "ERROR " : ""}${out.output[0]!.text}`;
		};
		const created = await run({ action: "create", name: "Water plants", prompt: "Remind me to water the plants.", cron: "0 8 * * *", timeZone: "Europe/London" });
		const id = /rt_[\w-]+/.exec(created)![0];
		return {
			created,
			badCron: await run({ action: "create", name: "x", prompt: "y", cron: "every day" }),
			badZone: await run({ action: "create", name: "x", prompt: "y", cron: "0 8 * * *", timeZone: "Mars/Olympus" }),
			list: await run({ action: "list" }),
			paused: await run({ action: "update", id, active: false, cron: "30 7 * * 1-5" }),
			ownersUpdate: await run({ action: "update", id: owners.id, prompt: "Do something else." }),
			ownersCancel: await run({ action: "cancel", id: owners.id }),
			cancelled: await run({ action: "cancel", id }),
		};
	});
	expect(result.created).toMatch(/^Scheduled\.\n- rt_\S+ "Water plants" \(on; cron "0 8 \* \* \*" Europe\/London; next \S+; yours\)/);
	expect(result.badCron).toMatch(/^ERROR .*five fields/);
	expect(result.badZone).toMatch(/^ERROR Mars\/Olympus is not a time zone/);
	expect(result.list).toContain('"Owner digest" (on; cron "0 9 * * 5" UTC');
	expect(result.list).toContain("the owner's, read only");
	expect(result.paused).toMatch(/"Water plants" \(paused; cron "30 7 \* \* 1-5" Europe\/London/);
	expect(result.ownersUpdate).toBe('ERROR "Owner digest" is the owner\'s routine; ask them to change it.');
	expect(result.ownersCancel).toMatch(/^ERROR /);
	expect(result.cancelled).toBe('Cancelled "Water plants".');
	const left = await bot.listRoutines(owner);
	expect(left.map((routine) => [routine.name, routine.prompt, routine.madeByBot ?? false])).toEqual([["Owner digest", "Digest.", false]]);
	// The owner sees each change in the chat.
	const events = (await bot.history(owner)).entries.flatMap((entry) => (entry.kind === "event" ? [entry.text] : []));
	expect(events).toEqual(['Scheduled the routine "Water plants"', 'Changed the routine "Water plants"', 'Cancelled the routine "Water plants"']);
});

it("refuses a save from a copy older than the stored routine", async () => {
	const owner = await signedInPrincipal();
	const bot = env.BOT.get(env.BOT.idFromName("routine-conflict-bot")) as DurableObjectStub<BotObject>;
	await bot.claim(owner, { provider: "fake", modelId: "fake-model" });
	const routine = await bot.createRoutine(owner, { name: "Digest", prompt: "One.", triggers: [], grant: noGrant });
	expect(routine.updatedAt).toBeTypeOf("number");
	// Tab A saves; tab B still holds the first copy.
	const saved = await bot.updateClientRoutine(owner, routine.id, { prompt: "Two." }, routine.updatedAt);
	expect("conflict" in saved).toBe(false);
	const stale = await bot.updateClientRoutine(owner, routine.id, { prompt: "Three." }, routine.updatedAt);
	expect(stale).toMatchObject({ conflict: { prompt: "Two." } });
	// From the newer copy it saves; without a copy (older clients) it always saves.
	const fresh = await bot.updateClientRoutine(owner, routine.id, { prompt: "Three." }, (saved as { updatedAt: number }).updatedAt);
	expect(fresh).toMatchObject({ prompt: "Three." });
	expect(await bot.updateClientRoutine(owner, routine.id, { prompt: "Four." })).toMatchObject({ prompt: "Four." });
});

it("keeps schedules on the wall clock across daylight-saving changes", () => {
	// New York springs forward on 2026-03-08 and falls back on 2026-11-01: 08:00 is 13:00 UTC before, 12:00 between.
	expect(nextFire("0 8 * * *", "America/New_York", Date.UTC(2026, 2, 7, 14))).toBe(Date.UTC(2026, 2, 8, 12));
	expect(nextFire("0 8 * * *", "America/New_York", Date.UTC(2026, 9, 31, 13))).toBe(Date.UTC(2026, 10, 1, 13));
	// London: 2026-03-29 and 2026-10-25.
	expect(nextFire("0 9 * * *", "Europe/London", Date.UTC(2026, 2, 28, 10))).toBe(Date.UTC(2026, 2, 29, 8));
	expect(nextFire("0 9 * * *", "Europe/London", Date.UTC(2026, 9, 24, 9))).toBe(Date.UTC(2026, 9, 25, 9));
	// 02:30 does not exist on the spring-forward day: that day's firing is not lost, it comes once, after the gap.
	const skipped = nextFire("30 2 * * *", "America/New_York", Date.UTC(2026, 2, 8, 5));
	expect(skipped).toBeGreaterThan(Date.UTC(2026, 2, 8, 6, 59));
	expect(skipped).toBeLessThanOrEqual(Date.UTC(2026, 2, 8, 7, 30));
	// 01:30 happens twice on the fall-back day: it fires once.
	const first = nextFire("30 1 * * *", "America/New_York", Date.UTC(2026, 10, 1, 4))!;
	expect(first).toBe(Date.UTC(2026, 10, 1, 5, 30));
	expect(nextFire("30 1 * * *", "America/New_York", first)).toBe(Date.UTC(2026, 10, 2, 6, 30));
});
