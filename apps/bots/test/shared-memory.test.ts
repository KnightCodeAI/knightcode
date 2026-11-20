// "Share with all my bots": a note the owner shared reaches every bot's prompt, not only the bot it came from.
import { env } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import { setModelsFactory } from "../src/bot/models.ts";
import { sharedText } from "../src/memory/index-file.ts";
import { fakeModels } from "./fake-model.ts";
import { signedInPrincipal } from "./helpers.ts";

afterEach(() => setModelsFactory(undefined));

it("puts the owner's shared notes in another bot's prompt", async () => {
	const owner = await signedInPrincipal();
	const user = env.USER.get(env.USER.idFromName(owner.accountId));
	await user.addSharedNotes([
		{ name: "lisbon-weather", description: "Daily Lisbon weather update", body: "Send it at 8am.", type: "fact", version: 1, updatedAt: 1, shared: true, outside: false } as never,
	]);
	const seen: string[] = [];
	const models = fakeModels([{ text: "ok" }], 40, (request) => seen.push(request));
	setModelsFactory(() => models);
	const bot = env.BOT.get(env.BOT.idFromName("shared-reader"));
	await bot.claim(owner, { provider: "fake", modelId: "fake-model" });
	await bot.submit(owner, "anything shared about the weather?", "r-shared");
	const deadline = Date.now() + 5_000;
	while (!seen.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
	expect(seen.join("\n")).toContain("Daily Lisbon weather update");
	expect(seen.join("\n")).toContain("Send it at 8am.");
});

it("caps the shared section", () => {
	const notes = Array.from({ length: 60 }, (_, i) => ({ name: `n${i}`, description: `fact ${i}`, body: "x".repeat(1000) }));
	const text = sharedText(notes)!;
	expect(text).toContain("…and 10 more");
	expect(text).not.toContain("x".repeat(401));
	expect(sharedText([])).toBeUndefined();
});
