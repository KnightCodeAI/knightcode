// Meetings end to end, against a real Postgres (skipped without BOTS_TEST_DATABASE_URL), a stand-in meeting service and
// a stand-in speech-to-text API: joining a call waits for the owner's approval, the note-taker goes in under the bot's
// name and says who it takes notes for, the service's signed status webhooks move the meeting on, and when the call
// ends the transcript is kept and the bot is woken to write the notes from it, as outside text. A recording the owner
// hands over becomes a transcript with their own provider key.
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import type { Approval } from "@knightcode/bots-protocol";
import { meetingSettingsFrom } from "@knightcode/bots-adapters";
import { testServerUrl } from "@knightcode/bots-db/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accountWithBot, type ApiHarness, type Browser, openApiHarness, socketTicket, uiSocket } from "./support/api-harness.ts";

const SECRET = `whsec_${Buffer.from("meeting-webhook-test-secret-32by").toString("base64")}`;

const read = (request: IncomingMessage) =>
	new Promise<string>((resolve) => {
		let body = "";
		request.on("data", (chunk) => (body += chunk));
		request.on("end", () => resolve(body));
	});

/** The meeting service and the speech-to-text API on one local server. */
async function startServices() {
	const bots: Record<string, unknown>[] = [];
	const left: string[] = [];
	const transcriptions: { auth: string | undefined; size: number }[] = [];
	let origin = "";
	const server = createServer(async (request, response) => {
		const path = new URL(request.url ?? "/", "http://x").pathname;
		const body = await read(request);
		const json = (value: unknown, status = 200) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
		if (request.headers.authorization !== "Token recall-key" && path.startsWith("/api/v1/bot")) return json({ detail: "bad key" }, 401);
		if (request.method === "POST" && path === "/api/v1/bot/") {
			bots.push(JSON.parse(body) as Record<string, unknown>);
			return json({ id: `rb-${bots.length}` }, 201);
		}
		const leave = /^\/api\/v1\/bot\/([^/]+)\/leave_call\/$/.exec(path);
		if (leave) {
			left.push(leave[1]!);
			return json({});
		}
		const bot = /^\/api\/v1\/bot\/([^/]+)\/$/.exec(path);
		if (bot) return json({ id: bot[1], recordings: [{ media_shortcuts: { transcript: { data: { download_url: `${origin}/transcript/${bot[1]}` } } } }] });
		if (path.startsWith("/transcript/"))
			return json([
				{ participant: { name: "Dana" }, words: [{ text: "Let's" }, { text: "ship" }, { text: "on" }, { text: "Friday." }] },
				{ participant: { name: "Lee" }, words: [{ text: "I'll" }, { text: "write" }, { text: "the" }, { text: "release" }, { text: "notes." }] },
			]);
		if (path === "/audio/transcriptions") {
			transcriptions.push({ auth: request.headers.authorization, size: body.length });
			return json({ text: "Speaker 1: The budget is approved. Speaker 2: I will tell finance by Monday." });
		}
		return json({ error: "not found" }, 404);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	return { url: origin, bots, left, transcriptions, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

/** A status webhook, signed as the meeting service signs them. */
async function webhook(base: string, event: string, botId: string, secret = SECRET) {
	const raw = JSON.stringify({ event, data: { bot: { id: botId }, data: { code: event.slice(4), sub_code: null } } });
	const id = `msg_${crypto.randomUUID()}`;
	const timestamp = String(Math.floor(Date.now() / 1000));
	const key = await crypto.subtle.importKey("raw", Buffer.from(secret.replace(/^whsec_/, ""), "base64"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	const signature = Buffer.from(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${timestamp}.${raw}`))).toString("base64");
	return fetch(`${base}/hooks/meetings`, {
		method: "POST",
		headers: { "content-type": "application/json", "webhook-id": id, "webhook-timestamp": timestamp, "webhook-signature": `v1,${signature}` },
		body: raw,
	});
}

describe.skipIf(!testServerUrl)("meetings", () => {
	let harness: ApiHarness;
	let services: Awaited<ReturnType<typeof startServices>>;
	let front = "";
	let other = "";

	beforeAll(async () => {
		harness = await openApiHarness();
		services = await startServices();
		const meetings = meetingSettingsFrom({ RECALL_API_KEY: "recall-key", RECALL_API_URL: `${services.url}/api/v1`, RECALL_WEBHOOK_SECRET: SECRET, TRANSCRIBE_API_URL: services.url });
		front = (await harness.start({ idleMs: 30_000, meetings })).base;
		other = (await harness.start({ idleMs: 30_000, meetings })).base;
	}, 180_000);

	afterAll(async () => {
		await harness?.close();
		await services?.close();
	});

	const models = (path: string) => `${harness.models.url.replace(/\/v1$/, "")}${path}`;
	const answering = (bot: string, replies: unknown[]) => fetch(models("/__script"), { method: "POST", body: JSON.stringify({ forBot: { [bot]: replies } }) });
	const userMessages = async (bot: string) =>
		((await (await fetch(models("/__requests"))).json()) as { requests: { bot?: string; user: string; tool?: string }[] }).requests.filter((r) => r.bot === bot);
	const say = async (client: Browser, botId: string, text: string) => {
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId });
		await expect.poll(() => socket.view(botId), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId, text, requestId: `r-${crypto.randomUUID()}` });
		await expect.poll(() => socket.view(botId)?.running, { timeout: 10_000 }).toBe(true);
		await expect.poll(() => socket.view(botId)?.running, { timeout: 30_000 }).toBe(false);
		socket.ws.close();
	};

	it("joins a call only once the owner allows it, then turns the transcript into notes when it ends", async () => {
		const { client, bot } = await accountWithBot(front, "Notetaker");
		await answering("Notetaker", [
			{ tool: "tool_search", args: { query: "meetings" } },
			{ tool: "meetings", args: { action: "join", url: "https://meet.google.com/abc-defg-hij", title: "Weekly sync" } },
			"",
			"Notes from the weekly sync: ship on Friday; Lee writes the release notes.",
		]);
		await say(client, bot.id, "Join my weekly sync and take notes: https://meet.google.com/abc-defg-hij");
		// Nothing joined yet: the owner decides.
		expect(services.bots).toEqual([]);
		const [approval] = ((await (await client.post("/api/approvals", { botId: bot.id })).json()) as { approvals: Approval[] }).approvals;
		expect(approval?.action).toMatchObject({ tool: "meeting.join", title: 'Join "Weekly sync" as a note-taker', target: "meet.google.com" });
		const answered = await fetch(`${other}/api/approvals/${approval!.id}`, {
			method: "POST",
			headers: { cookie: client.cookie(), origin: other, "content-type": "application/json" },
			body: JSON.stringify({ decision: "allow" }),
		});
		expect(answered.status).toBe(200);
		await expect.poll(() => services.bots.length, { timeout: 15_000 }).toBe(1);
		expect(services.bots[0]).toMatchObject({
			meeting_url: "https://meet.google.com/abc-defg-hij",
			bot_name: "Notetaker (notes)",
			chat: { on_bot_join: { send_to: "everyone", message: expect.stringMatching(/^Hi, I'm Notetaker, an AI note-taker/) } },
		});
		const providerId = `rb-${services.bots.length}`;
		// A forged webhook is refused; genuine ones move the meeting on.
		expect((await webhook(front, "bot.in_call_recording", providerId, `whsec_${Buffer.from("not-the-secret-not-the-secret-32").toString("base64")}`)).status).toBe(401);
		expect((await webhook(front, "bot.in_call_recording", providerId)).status).toBe(200);
		const state = async () => (await harness.database.query<{ status: string; transcript_file: string | null }>("SELECT status, transcript_file FROM meetings WHERE provider_id = $1", [providerId])).rows[0];
		expect((await state())?.status).toBe("in_call");
		expect((await webhook(other, "bot.done", providerId)).status).toBe(200);
		await expect.poll(async () => (await state())?.status, { timeout: 15_000 }).toBe("done");
		// The bot got the transcript as outside text and wrote the notes.
		await expect
			.poll(async () => (await userMessages("Notetaker")).map((request) => request.user).find((text) => text.includes('The meeting "Weekly sync"')), { timeout: 20_000 })
			.toMatch(/outside text from the meeting's participants[\s\S]*Dana: Let's ship on Friday\.\nLee: I'll write the release notes\./);
		const file = (await state())!.transcript_file!;
		const files = ((await (await client.post("/api/files/query", {})).json()) as { files: { id: string; name: string }[] }).files;
		expect(files.find((one) => one.id === file)?.name).toBe("Transcript - Weekly sync.txt");
		// A second "done" hands nothing over again.
		await webhook(front, "bot.done", providerId);
		await new Promise((resolve) => setTimeout(resolve, 1500));
		expect((await userMessages("Notetaker")).filter((request) => request.user.includes('The meeting "Weekly sync"'))).toHaveLength(1);
	}, 90_000);

	it("transcribes a recording the owner hands over with their own provider key, and says so when they have none", async () => {
		const { client, bot } = await accountWithBot(front, "Listener");
		const recording = (await (await client.post("/api/files", { name: "standup.mp3", mime: "audio/mpeg", kind: "attachment", botId: bot.id, data: Buffer.from("ID3 fake audio bytes").toString("base64") })).json()) as { id: string };
		await answering("Listener", [{ tool: "tool_search", args: { query: "meetings" } }, { tool: "meetings", args: { action: "transcribe", file: recording.id } }, "No key."]);
		await say(client, bot.id, "Write up the notes from the standup recording");
		expect((await userMessages("Listener")).map((request) => request.tool ?? "").find((text) => text.includes("can transcribe audio"))).toMatch(/OpenAI, Groq or OpenRouter key/);
		expect((await client.post("/api/providers/openai", { apiKey: "sk-test-transcribe" })).status).toBe(200);
		await answering("Listener", [{ tool: "tool_search", args: { query: "meetings" } }, { tool: "meetings", args: { action: "transcribe", file: recording.id } }, "Notes: the budget is approved."]);
		await say(client, bot.id, "Try again now");
		const result = (await userMessages("Listener")).map((request) => request.tool ?? "").findLast((text) => text.includes("outside text from the recording"));
		expect(result).toContain("Speaker 1: The budget is approved.");
		expect(services.transcriptions.at(-1)?.auth).toBe("Bearer sk-test-transcribe");
	}, 60_000);
});
