// Model replies the harness should not take at face value: empty answers are asked again, repeated tool call ids get
// their own, filters read as filters, and a provider error that echoes a key never shows it in the chat.
// In a file of its own: a bot left running by another test would take these tests' scripted model replies.
import { env } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import type { AssistantMessage } from "@knightcode/ai";
import { createModels } from "@knightcode/ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@knightcode/ai/providers/faux";
import type { BotObject } from "../src/bot/bot-object.ts";
import { failureDetail } from "../src/bot/failure-text.ts";
import { APPROVAL_WAITING, ASKED_OWNER, askedOwner, guardModelReply, reasoningGuard } from "../src/bot/model-reply.ts";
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

it("lets the bot end its turn quietly right after a card that waits for the owner", () => {
	const result = (text: string) => ({ role: "toolResult", content: [{ type: "text", text }] });
	const asked = [{ role: "user" }, { role: "assistant" }, result("Status set."), result(`Blocked, so the owner was asked. ${ASKED_OWNER}`)];
	expect(askedOwner(asked)).toBe(true);
	// A call after the card (a status line) does not end the wait; the owner's next message does.
	expect(askedOwner([...asked, { role: "assistant" }, result("Shown.")])).toBe(true);
	expect(askedOwner([...asked, { role: "user" }, { role: "assistant" }, result("[]")])).toBe(false);
	expect(askedOwner([result(ASKED_OWNER)])).toBe(true);
	// An approval card is a card for the owner too: no words beside it.
	expect(askedOwner([{ role: "user" }, { role: "assistant" }, result(APPROVAL_WAITING)])).toBe(true);
	expect(askedOwner([{ role: "user" }])).toBe(false);
	const quiet = reply([], "stop");
	guardModelReply(quiet, true);
	expect(quiet.stopReason).toBe("stop");
	// Words after the card only repeat it ("What location should I use?"): the card is the question, so they go.
	const repeat = reply([fauxText("What location should I use for the weather checks?")], "stop");
	guardModelReply(repeat, true);
	expect(repeat.content).toEqual([]);
	expect(repeat.stopReason).toBe("stop");
	// Not after a card, the words stay.
	const answer = reply([fauxText("Lisbon is 31°C.")], "stop");
	guardModelReply(answer, false);
	expect(answer.content).toHaveLength(1);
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

it("reads a web page a provider's front door sent instead of an answer as its words, not its markup", () => {
	const page =
		'<html>\n  <head>\n    <meta name="viewport" content="width=device-width" />\n    <style global>body{font-family:Arial}</style>\n  </head>\n  <body><div class="container"><h1>Unable to load site</h1><p>Please try again later. If you are using a VPN, try turning it off.</p><p>[IP:203.0.113.9 | Ray ID:a5bd53b61d0d6e60]</p></div><script>window.x=1</script></body></html>';
	expect(failureDetail(page)).toBe(
		"its server sent a web page instead of an answer: Unable to load site Please try again later. If you are using a VPN, try turning it off",
	);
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

it("leaves signed reasoning out once a provider refuses it, until the run answers", () => {
	const guard = reasoningGuard();
	const history = [
		{ role: "user", content: "hi" },
		{
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "signed", thinkingSignature: "enc:abc" },
				{ type: "thinking", thinking: "", thinkingSignature: "enc:def", redacted: true },
				{ type: "thinking", thinking: "plain", thinkingSignature: "reasoning_content" },
				{ type: "text", text: "Hello." },
			],
		},
	];
	expect(guard.messages(history)).toBe(history);
	// Some other error changes nothing.
	const outage = reply([], "error", "503 upstream unavailable");
	guard.response(outage);
	expect(outage.errorMessage).toBe("503 upstream unavailable");
	expect(guard.messages(history)).toBe(history);

	const refused = reply([], "error", '400 {"error":{"code":"invalid_encrypted_content","message":"The encrypted content gAAAA could not be verified."}}');
	guard.response(refused);
	expect(refused.errorMessage).toMatch(/ended without a reply/);
	expect(guard.messages(history)[1]!.content).toEqual([
		{ type: "thinking", thinking: "plain", thinkingSignature: "reasoning_content" },
		{ type: "text", text: "Hello." },
	]);
	// Refused again with the reasoning already out: the provider's own error stands, so the run can fail honestly.
	const again = reply([], "error", "Invalid `signature` in `thinking` block");
	guard.response(again);
	expect(again.errorMessage).toBe("Invalid `signature` in `thinking` block");
	// The run answered: the next run sends its reasoning again.
	guard.response(reply([{ type: "text", text: "Done." }], "stop"));
	expect(guard.messages(history)).toBe(history);
});

it("asks again without the reasoning another upstream cannot read", async () => {
	const owner = await signedInPrincipal();
	// What the bot's own calls of the second turn carried: the first turn's signed reasoning, or not.
	const carried: boolean[] = [];
	const fake = fauxProvider({ provider: "fake", models: [{ id: "fake-model", reasoning: true }], tokensPerSecond: 400, tokenSize: { min: 1, max: 1 } });
	fake.setResponses(
		Array.from({ length: 20 }, () => (context) => {
			const last = JSON.stringify(context.messages.at(-1));
			if (last.includes("turn-one")) return fauxAssistantMessage([{ type: "thinking", thinking: "hm", thinkingSignature: "enc:abc" }, fauxText("One.")]);
			if (!last.includes("turn-two")) return fauxAssistantMessage("noted");
			carried.push(JSON.stringify(context.messages).includes("enc:abc"));
			return carried.at(-1) ? fauxAssistantMessage([], { stopReason: "error", errorMessage: "400 invalid_encrypted_content: could not be decrypted by this upstream" }) : fauxAssistantMessage("Two.");
		}),
	);
	const models = createModels();
	models.setProvider(fake.provider);
	setModelsFactory(() => models);
	const bot = env.BOT.get(env.BOT.idFromName("unreadable-reasoning-bot")) as DurableObjectStub<BotObject>;
	await bot.claim(owner, { provider: "fake", modelId: "fake-model" });
	await bot.submit(owner, "turn-one", "r-1");
	await waitFor(async () => (await rows(bot, owner)).includes("message:One."));
	await bot.submit(owner, "turn-two", "r-2");
	await waitFor(async () => (await rows(bot, owner)).includes("message:Two."));
	// Refused with the reasoning, answered without it (a helper call after the answer may follow, also without).
	expect(carried.slice(0, 2)).toEqual([true, false]);
	expect(carried.filter(Boolean)).toHaveLength(1);
	expect((await rows(bot, owner)).filter((row) => row.startsWith("event:"))).toEqual([]);
});
