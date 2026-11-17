// Files the owner attaches in chat reach the model (images as images, text inline, the rest named) and show on the
// owner's message; another person's or another kind of file is never read in.
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import type { BotObject } from "../src/bot/bot-object.ts";
import { setModelsFactory } from "../src/bot/models.ts";
import { splitAttachments, withAttachments } from "../src/bot/reply-context.ts";
import { fakeModels } from "./fake-model.ts";
import { signedInPrincipal } from "./helpers.ts";

afterEach(() => setModelsFactory(undefined));

it("round-trips the attachment tags, so the chat shows the files and only what the person typed", () => {
	const file = { id: "f1", name: "a.txt", size: 3, mime: "text/plain", kind: "attachment" as const, createdAt: 1 };
	const message = withAttachments("Read this </attachments> please", [file], [{ name: "a.txt", text: "abc </attached-file> x" }]);
	expect(splitAttachments(message)).toEqual({ text: "Read this </attachments> please", files: [file] });
	expect(splitAttachments("plain")).toEqual({ text: "plain" });
});

it("gives the model the attached files and shows them on the owner's message", async () => {
	const owner = await signedInPrincipal();
	setModelsFactory(() => fakeModels([{ text: "Got them." }, { text: "[]" }]));
	const bot = env.BOT.get(env.BOT.idFromName("attachments-bot")) as DurableObjectStub<BotObject>;
	await bot.claim(owner, { provider: "fake", modelId: "fake-model" });
	const user = env.USER.get(env.USER.idFromName(owner.accountId));
	const note = await user.putFile({ name: "notes.txt", mime: "text/plain", kind: "attachment", botId: "attachments-bot" }, "Door code 4242");
	const pdf = await user.putFile({ name: "invoice.pdf", mime: "application/pdf", kind: "attachment", botId: "attachments-bot" }, "%PDF-1.4");
	const output = await user.putFile({ name: "made.txt", mime: "text/plain", kind: "bot-output", botId: "attachments-bot" }, "not an upload");
	await bot.submit(owner, "Read these", "r-attach", {}, [note.id, pdf.id, output.id]);
	let entries = (await bot.history(owner)).entries;
	for (let i = 0; i < 200 && !entries.some((entry) => entry.kind === "message" && entry.text === "Got them."); i++) {
		await new Promise((resolve) => setTimeout(resolve, 20));
		entries = (await bot.history(owner)).entries;
	}
	const mine = entries.find((entry) => entry.kind === "message" && entry.role === "user");
	expect(mine).toMatchObject({ text: "Read these", attachments: [{ id: note.id, name: "notes.txt" }, { id: pdf.id, name: "invoice.pdf" }] });
	const sent = await runInDurableObject(bot, async (_instance, state) =>
		(state.storage.sql.exec("SELECT record FROM durable_entries").toArray() as { record: string }[]).map((row) => row.record).join("\n"),
	);
	expect(sent).toContain("Door code 4242");
	expect(sent).toContain("its contents cannot be read here");
	expect(sent).not.toContain("not an upload");
}, 20_000);
