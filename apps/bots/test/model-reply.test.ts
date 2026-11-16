// Model replies the harness should not take at face value: empty answers are asked again, repeated tool call ids get
// their own, filters read as filters, and a provider error that echoes a key never shows it in the chat.
// In a file of its own: a bot left running by another test would take these tests' scripted model replies.
import { env } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import type { AssistantMessage } from "@knightcode/ai";
import type { BotObject } from "../src/bot/bot-object.ts";
import { failureDetail } from "../src/bot/failure-text.ts";
import { guardModelReply } from "../src/bot/model-reply.ts";
import { setModelsFactory } from "../src/bot/models.ts";
import { redactSecrets } from "../src/memory/redact.ts";
import { fakeModels } from "./fake-model.ts";
import { signedInPrincipal } from "./helpers.ts";

afterEach(() => setModelsFactory(undefined));

async function waitFor(check: () => Promise<boolean>, timeoutMs = 15_000): Promise<void> {
	const end = Date.now() + timeoutMs;
	while (!(await check())) {
		if (Date.now() > end) throw new Error("timed out");
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}
const rows = async (bot: DurableObjectStub<BotObject>, owner: Awaited<ReturnType<typeof signedInPrincipal>>) =>
	(await bot.history(owner)).entries.flatMap((entry) => (entry.kind === "message" || entry.kind === "event" ? [`${entry.kind}:${entry.text}`] : []));

const reply = (content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"], errorMessage?: string) =>
	({ role: "assistant", content, stopReason, errorMessage, api: "faux", provider: "fake", model: "m", usage: {}, timestamp: 0 }) as unknown as AssistantMessage;

it("turns empty and thinking-only replies into retryable errors and leaves real ones alone", () => {
	const empty = reply([{ type: "text", text: "  " }], "stop");
	guardModelReply(empty);
	expect(empty.stopReason).toBe("error");
	expect(empty.errorMessage).toMatch(/ended without/);
	const thinking = reply([{ type: "thinking", thinking: "hmm" }], "stop");
	guardModelReply(thinking);
	expect(thinking.stopReason).toBe("error");
	const real = reply([{ type: "text", text: "Hi" }], "stop");
	guardModelReply(real);
	expect(real.stopReason).toBe("stop");
});

it("gives repeated and empty tool call ids their own", () => {
	const message = reply(
		[
			{ type: "toolCall", id: "call_0", name: "a", arguments: {} },
			{ type: "toolCall", id: "call_0", name: "b", arguments: {} },
			{ type: "toolCall", id: "", name: "c", arguments: {} },
		],
		"toolUse",
	);
	guardModelReply(message);
	const ids = message.content.map((block) => (block.type === "toolCall" ? block.id : ""));
	expect(ids[0]).toBe("call_0");
	expect(new Set(ids).size).toBe(3);
	expect(ids.every(Boolean)).toBe(true);
});

it("names content filters and region refusals", () => {
	const filtered = reply([], "error", "Provider finish_reason: content_filter");
	guardModelReply(filtered);
	expect(filtered.errorMessage).toBe("The provider's content filter blocked this reply");
	const region = reply([], "error", '403 {"error":{"code":"unsupported_country_region_territory"}}');
	guardModelReply(region);
	expect(region.errorMessage).toBe("The provider does not serve this region");
});

it("redacts keys, URL credentials and card numbers, and leaves timestamps alone", () => {
	expect(failureDetail('400 {"error":{"message":"bad key sk-proj-abcdefghijklmnopqrstu at https://x.test/v1?key=AIzaSecret123&alt=sse"}}')).toBe(
		"bad key [redacted] at https://x.test/v1?key=[redacted]&alt=sse",
	);
	expect(redactSecrets("proxy https://me:hunter2@proxy.test:8080")).toBe("proxy https://me:[redacted]@proxy.test:8080");
	expect(redactSecrets("visa 4242 4242 4242 4242, amex 3782-822463-10005, diners 3056 930902 5904")).toBe(
		"visa [redacted], amex [redacted], diners [redacted]",
	);
	expect(redactSecrets("at 1731772800000, order 4242424242424241")).toBe("at 1731772800000, order 4242424242424241");
});

it("asks again after an empty reply instead of answering with nothing", async () => {
	const owner = await signedInPrincipal();
	const models = fakeModels([{ text: "" }, { text: "Second try." }]);
	setModelsFactory(() => models);
	const bot = env.BOT.get(env.BOT.idFromName("empty-reply-bot")) as DurableObjectStub<BotObject>;
	await bot.claim(owner, { provider: "fake", modelId: "fake-model" });
	await bot.submit(owner, "hello", "r-1");
	await waitFor(async () => (await rows(bot, owner)).includes("message:Second try."));
	expect((await rows(bot, owner)).filter((row) => row.startsWith("message:"))).toEqual(["message:hello", "message:Second try."]);
});

it("never shows a key a provider echoes back", async () => {
	const owner = await signedInPrincipal();
	const models = fakeModels([{ error: '401 {"error":{"message":"Incorrect API key provided: sk-proj-abcdefghijklmnopqrstu"}}' }]);
	setModelsFactory(() => models);
	const bot = env.BOT.get(env.BOT.idFromName("echoed-key-bot")) as DurableObjectStub<BotObject>;
	await bot.claim(owner, { provider: "fake", modelId: "fake-model" });
	await bot.submit(owner, "hello", "r-1");
	await waitFor(async () => (await rows(bot, owner)).some((row) => row.includes("did not answer")));
	const shown = (await rows(bot, owner)).join("\n");
	expect(shown).toContain("Incorrect API key provided: [redacted]");
	expect(shown).not.toContain("sk-proj");
});
