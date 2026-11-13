// A bot keeps its own skills (save_skill, delete_skill), never the owner's, and checks what it has (list_abilities).
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import type { BotObject } from "../src/bot/bot-object.ts";
import { setModelsFactory } from "../src/bot/models.ts";
import { fakeModels } from "./fake-model.ts";
import { signedInPrincipal } from "./helpers.ts";

afterEach(() => setModelsFactory(undefined));

it("saves, updates and deletes only the bot's own skills, and lists what it really has", async () => {
	const owner = await signedInPrincipal();
	const models = fakeModels([{ text: "ok" }]);
	setModelsFactory(() => models);
	const bot = env.BOT.get(env.BOT.idFromName("skill-tools-bot")) as DurableObjectStub<BotObject>;
	await bot.claim(owner, { provider: "fake", modelId: "fake-model" });
	const user = env.USER.get(env.USER.idFromName(owner.accountId));
	await user.skillAdd({ name: "Weekly report", description: "Every Friday", content: "1. Collect.", scope: "user" });
	await bot.createRoutine(owner, { name: "Friday digest", prompt: "Send the digest.", triggers: [{ kind: "schedule", cron: "0 9 * * 5", timeZone: "UTC" }], grant: { actions: [], targets: [], limits: {} } });

	const output = await runInDurableObject(bot, async (instance) => {
		const object = instance as unknown as BotObject;
		const tool = (name: string) => object.tools().find((candidate) => candidate.name === name)!;
		const run = async (name: string, args: Record<string, unknown>) => {
			const result = (await tool(name).execute(args as never, undefined as never, undefined as never)) as { output: { text: string }[]; isError?: boolean };
			return `${result.isError ? "ERROR " : ""}${result.output[0]!.text}`;
		};
		expect(tool("list_abilities").deferred).toBe(true);
		return {
			saved: await run("save_skill", { name: "Triage", description: "When mail piles up", content: "1. Sort." }),
			updated: await run("save_skill", { name: "triage", description: "When mail piles up", content: "1. Sort.\n2. Reply." }),
			owners: await run("save_skill", { name: "Weekly report", description: "x", content: "y" }),
			deleteOwners: await run("delete_skill", { name: "Weekly report" }),
			inventory: await run("list_abilities", {}),
			deleted: await run("delete_skill", { name: "Triage" }),
			missing: await run("delete_skill", { name: "Triage" }),
		};
	});
	expect(output.saved).toBe('Saved your skill "Triage".');
	expect(output.updated).toBe('Updated your skill "triage".');
	expect(output.owners).toMatch(/^ERROR "Weekly report" is the owner's/);
	expect(output.deleteOwners).toMatch(/^ERROR You have no skill of your own named "Weekly report"/);
	expect(output.inventory).toContain("- triage (yours, you may change it): When mail piles up");
	expect(output.inventory).toContain("- Weekly report (the owner's): Every Friday");
	expect(output.inventory).toMatch(/- Friday digest \(on; schedule 0 9 \* \* 5 UTC; next \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\)/);
	expect(output.inventory).toContain("Apps you may use (0):");
	expect(output.deleted).toBe('Deleted your skill "triage".');
	expect(output.missing).toMatch(/^ERROR/);
	// The owner's skill is untouched, and the chat shows what the bot changed.
	expect((await user.skillList({})).find((skill) => skill.name === "Weekly report")?.content).toBe("1. Collect.");
	const events = (await bot.history(owner)).entries.flatMap((entry) => (entry.kind === "event" ? [entry.text] : []));
	expect(events).toEqual(['Saved a new skill "Triage"', 'Updated its skill "triage"', 'Deleted its skill "triage"']);
});
