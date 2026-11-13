// Backup models: when a bot's model does not answer, the run carries on with the account's next backup.
// In a file of its own: a bot left running by another test would take these tests' scripted model replies.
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
const rows = async (bot: DurableObjectStub<BotObject>, owner: Awaited<ReturnType<typeof signedInPrincipal>>) =>
	(await bot.history(owner)).entries.flatMap((entry) => (entry.kind === "message" || entry.kind === "event" ? [`${entry.kind}:${entry.text}`] : []));

it("keeps only the account's own models as backups, each once", async () => {
	const owner = await signedInPrincipal();
	const models = fakeModels([{ text: "unused" }]);
	setModelsFactory(() => models);
	const user = env.USER.get(env.USER.idFromName(owner.accountId));
	const kept = await user.setBackupModels([
		{ provider: "fake", modelId: "fake-fast" },
		{ provider: "fake", modelId: "fake-fast" },
		{ provider: "elsewhere", modelId: "not-mine" },
	]);
	expect(kept).toEqual([{ provider: "fake", modelId: "fake-fast" }]);
	expect(await user.backupModels()).toEqual(kept);
});

it("says what failed when there is no backup, and carries on with the backup when there is one", async () => {
	const owner = await signedInPrincipal();
	// An error no retry can fix, then the answer the next model gives.
	const models = fakeModels([{ error: "401 Unauthorized: invalid api key" }, { text: "From the backup." }]);
	setModelsFactory(() => models);
	const user = env.USER.get(env.USER.idFromName(owner.accountId));
	const bot = env.BOT.get(env.BOT.idFromName("backup-models-bot")) as DurableObjectStub<BotObject>;
	await bot.claim(owner, { provider: "fake", modelId: "fake-model" });
	await user.setBackupModels([{ provider: "fake", modelId: "fake-fast" }]);
	await bot.submit(owner, "hello", "r-1");
	await waitFor(async () => (await rows(bot, owner)).includes("message:From the backup."));
	const shown = await rows(bot, owner);
	expect(shown[0]).toBe("message:hello");
	expect(shown.some((row) => /^event:.* did not answer\. Carrying on with /.test(row))).toBe(true);
	// The bot's own model is still its setting.
	expect((await bot.entity(owner)).model).toMatchObject({ provider: "fake", modelId: "fake-model" });
});
