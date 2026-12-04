// The finish check on Node, against a real Postgres (skipped without BOTS_TEST_DATABASE_URL) and the fake model server:
// a bot that stops with the owner's task half done is sent on by the check (a line in the chat says why, the note to
// the bot stays hidden), at most twice per request; a finished task, a routine's run and a bot whose owner turned the
// check off are left as they ended.
import { testServerUrl } from "@knightcode/bots-db/testing";
import type { Bot } from "@knightcode/bots-protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accountWithBot, type ApiHarness, type Browser, openApiHarness, socketTicket, uiSocket } from "./support/api-harness.ts";

describe.skipIf(!testServerUrl)("the finish check", () => {
	let harness: ApiHarness;
	let front = "";

	beforeAll(async () => {
		harness = await openApiHarness();
		front = (await harness.start({ idleMs: 30_000 })).base;
	}, 180_000);

	afterAll(async () => {
		await harness?.close();
	});

	const models = () => harness.models.url.replace(/\/v1$/, "");
	const script = (body: unknown) => fetch(`${models()}/__script`, { method: "POST", body: JSON.stringify(body) });
	const checks = async () =>
		((await (await fetch(`${models()}/__finish`)).json()) as { checks: { input: string; answer: string }[] }).checks;
	const requests = async (bot: string) =>
		((await (await fetch(`${models()}/__requests`)).json()) as { requests: { bot?: string; user: string }[] }).requests.filter(
			(request) => request.bot === bot,
		);
	const open = async (client: Browser, botId: string, text: string) => {
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId });
		await expect.poll(() => socket.view(botId), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId, text, requestId: `r-${crypto.randomUUID()}` });
		return socket;
	};
	const events = (socket: Awaited<ReturnType<typeof open>>, botId: string) =>
		(socket.view(botId)?.entries ?? []).flatMap((entry) => (entry.kind === "event" ? [entry.text] : []));

	it("sends a bot that stopped half way on, says so in the chat, and hides the note it gets", async () => {
		const { client, bot } = await accountWithBot(front, "Halfway");
		await script({
			forBot: { Halfway: ["I checked the first site. Next I'll check the other two.", "All three sites are up."] },
			finishFor: {
				"check the three status pages": '{"verdict": "continue", "missing": "Two of the three sites are not checked yet."}',
			},
		});
		const socket = await open(client, bot.id, "check the three status pages and tell me which are down");
		await expect.poll(() => socket.messages(bot.id), { timeout: 30_000 }).toContain("assistant: All three sites are up.");
		expect(events(socket, bot.id)).toContain("Not finished yet: Two of the three sites are not checked yet. Kept going.");
		// The bot heard what was left, as a note the chat does not show.
		const asked = await requests("Halfway");
		expect(asked.at(-1)?.user).toMatch(/^<finish-check>A check of your last answer .*Two of the three sites/);
		expect(JSON.stringify(socket.view(bot.id)!.entries)).not.toMatch(/finish-check|A check of your last answer/);
		// The check saw the owner's words and the bot's answer; the second answer was checked too (done).
		const seen = await checks();
		expect(seen.some((check) => check.input.includes("Next I'll check the other two."))).toBe(true);
		await expect.poll(async () => (await checks()).some((check) => check.input.includes("All three sites are up.")), { timeout: 15_000 }).toBe(true);
		await expect.poll(() => socket.view(bot.id)?.running, { timeout: 15_000 }).toBe(false);
		expect(events(socket, bot.id).filter((text) => text.startsWith("Not finished yet"))).toHaveLength(1);
	}, 60_000);

	it("sends one request on at most twice", async () => {
		const { client, bot } = await accountWithBot(front, "Stubborn");
		const left = '{"verdict": "continue", "missing": "The report is not written."}';
		await script({
			forBot: { Stubborn: ["Starting the report.", "Still working on it.", "Here is part of it."] },
			finishFor: { "write the weekly report": left },
		});
		// Each scripted answer is taken once: the second check is known by the bot's second answer. The third is never
		// asked: the request was sent on twice already.
		await script({ finishFor: { "Still working on it.": left } });
		const socket = await open(client, bot.id, "write the weekly report");
		await expect.poll(() => socket.messages(bot.id), { timeout: 30_000 }).toContain("assistant: Here is part of it.");
		await expect.poll(() => socket.view(bot.id)?.running, { timeout: 15_000 }).toBe(false);
		await new Promise((resolve) => setTimeout(resolve, 1_500));
		expect(events(socket, bot.id).filter((text) => text.startsWith("Not finished yet"))).toHaveLength(2);
		expect((await requests("Stubborn")).length).toBe(3);
		expect((await checks()).filter((check) => check.input.includes("write the weekly report"))).toHaveLength(2);
	}, 60_000);

	it("leaves a finished task, and a bot whose owner turned the check off, as they ended", async () => {
		const { client, bot } = await accountWithBot(front, "Done");
		await script({ forBot: { Done: ["It is 21°C in Paris."] } });
		const socket = await open(client, bot.id, "what is the weather in Paris");
		await expect.poll(() => socket.messages(bot.id), { timeout: 30_000 }).toContain("assistant: It is 21°C in Paris.");
		await expect.poll(async () => (await checks()).some((check) => check.input.includes("It is 21°C in Paris.")), { timeout: 15_000 }).toBe(true);
		expect(events(socket, bot.id).filter((text) => text.startsWith("Not finished yet"))).toEqual([]);

		const { client: other, bot: off } = await accountWithBot(front, "Unchecked");
		const updated = (await (await other.patch(`/api/bots/${off.id}`, { finishCheck: false })).json()) as Bot;
		expect(updated.finishCheck).toBe(false);
		await script({
			forBot: { Unchecked: ["I'll look into the invoices next."] },
			finishFor: { "sort the invoices by month": '{"verdict": "continue", "missing": "The invoices are not sorted."}' },
		});
		const second = await open(other, off.id, "sort the invoices by month");
		await expect.poll(() => second.messages(off.id), { timeout: 30_000 }).toContain("assistant: I'll look into the invoices next.");
		await expect.poll(() => second.view(off.id)?.running, { timeout: 15_000 }).toBe(false);
		await new Promise((resolve) => setTimeout(resolve, 1_500));
		expect((await checks()).some((check) => check.input.includes("sort the invoices by month"))).toBe(false);
		expect((await requests("Unchecked")).length).toBe(1);
	}, 60_000);

	it("is on for a new bot", async () => {
		const { bot } = await accountWithBot(front, "Fresh");
		expect((bot as Bot).finishCheck).toBe(true);
	});
});
