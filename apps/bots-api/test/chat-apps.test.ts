// The chat apps linked by a code (Discord, WhatsApp, Microsoft Teams, Google Chat, iMessage) end to end, against a real
// Postgres (skipped without BOTS_TEST_DATABASE_URL) and the chat-apps emulator: a code from Settings links a chat,
// its messages reach the bot, and the bot's answer goes back through that app. Forged requests are refused, a group
// hears only mentions, other people's words in a group are outside text, and iMessage stays with its own account.
import { hmacHex } from "@knightcode/bots-core/channels";
import { testServerUrl } from "@knightcode/bots-db/testing";
import type { Channels } from "@knightcode/bots-protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accountWithBot, type ApiHarness, type Browser, openApiHarness } from "./support/api-harness.ts";
import { ADDON_AUDIENCE, BLUEBUBBLES_PASSWORD, BOT_APP_ID, CHAT_AUDIENCE, DISCORD_BOT_ID, startChatApps } from "./support/chat-apps-emulator.ts";

describe.skipIf(!testServerUrl)("chat apps", () => {
	let harness: ApiHarness;
	let apps: Awaited<ReturnType<typeof startChatApps>>;
	let front = "";

	beforeAll(async () => {
		harness = await openApiHarness();
		apps = await startChatApps();
		const channels = { slack: {}, ...apps.settings };
		front = (await harness.start({ idleMs: 30_000, channels })).base;
		// A second process: only one of the two holds Discord's gateway.
		await harness.start({ idleMs: 30_000, channels });
	}, 180_000);

	afterAll(async () => {
		await harness?.close();
		await apps?.close();
	});

	const models = (path: string) => `${harness.models.url.replace(/\/v1$/, "")}${path}`;
	const answering = (bot: string, replies: string[]) => fetch(models("/__script"), { method: "POST", body: JSON.stringify({ forBot: { [bot]: replies } }) });
	const userMessages = async (bot: string) =>
		((await (await fetch(models("/__requests"))).json()) as { requests: { bot?: string; user: string }[] }).requests.filter((r) => r.bot === bot).map((r) => r.user);
	const code = async (client: Browser, app: string, botId: string) =>
		((await (await client.post(`/api/channels/apps/${app}/code`, { botId })).json()) as { code: string }).code;
	const sentTo = (app: string, to: string) => apps.sent.filter((one) => one.app === app && one.to === to).map((one) => one.text);

	it("lists the apps set up here, with where each code goes", async () => {
		const { client } = await accountWithBot(front, "Lister");
		const channels = (await (await client.get("/api/channels")).json()) as Channels;
		expect(channels.chatApps?.map((app) => app.id)).toEqual(["discord", "whatsapp", "teams", "googlechat", "imessage"]);
		expect(channels.chatApps?.find((app) => app.id === "whatsapp")?.how).toMatch(/WhatsApp/);
	});

	it("Discord: links a DM by code over the gateway, answers there, and in a server channel hears only mentions", async () => {
		const { client, bot } = await accountWithBot(front, "Disco");
		await answering("Disco", ["hi from discord", "on it in the channel"]);
		// Exactly one process holds the gateway.
		await expect.poll(() => apps.gatewayConnections(), { timeout: 15_000 }).toBe(1);
		const dmCode = await code(client, "discord", bot.id);
		apps.discordMessage({ id: "m1", channel_id: "c-dm-1", author: { id: "u-owner" }, content: dmCode });
		await expect.poll(() => sentTo("discord", "c-dm-1"), { timeout: 15_000 }).toEqual([expect.stringMatching(/^Linked/)]);
		apps.discordMessage({ id: "m2", channel_id: "c-dm-1", author: { id: "u-owner" }, content: "hello bot" });
		await expect.poll(() => userMessages("Disco"), { timeout: 20_000 }).toContain("hello bot");
		await expect.poll(() => sentTo("discord", "c-dm-1"), { timeout: 20_000 }).toContain("hi from discord");
		const reply = apps.sent.find((one) => one.text === "hi from discord")!;
		expect(reply.body).toMatchObject({ message_reference: { message_id: "m2" }, allowed_mentions: { parse: [] } });

		// A server channel: linked by mentioning the app with a code, then only mentions reach the bot.
		const roomCode = await code(client, "discord", bot.id);
		apps.discordMessage({ id: "g1", channel_id: "g-chan", guild_id: "guild", author: { id: "u-owner" }, content: `<@${DISCORD_BOT_ID}> ${roomCode}`, mentions: [{ id: DISCORD_BOT_ID }] });
		await expect.poll(() => sentTo("discord", "g-chan"), { timeout: 15_000 }).toEqual([expect.stringMatching(/^Linked\. Mention me/)]);
		apps.discordMessage({ id: "g2", channel_id: "g-chan", guild_id: "guild", author: { id: "u-other" }, content: "chatting among ourselves" });
		apps.discordMessage({ id: "g3", channel_id: "g-chan", guild_id: "guild", author: { id: "u-other" }, content: `<@${DISCORD_BOT_ID}> what's the plan?`, mentions: [{ id: DISCORD_BOT_ID }] });
		// Someone else's words in a group are outside text; the unaddressed message never reached the bot.
		await expect.poll(async () => (await userMessages("Disco")).at(-1), { timeout: 20_000 }).toMatch(/outside text from Discord[\s\S]*what's the plan\?/);
		expect((await userMessages("Disco")).some((text) => text.includes("chatting among ourselves"))).toBe(false);
		await expect.poll(() => sentTo("discord", "g-chan"), { timeout: 20_000 }).toContain("on it in the channel");
		const links = ((await (await client.get("/api/channels")).json()) as Channels).links.filter((link) => link.channel === "discord");
		expect(links.map((link) => [link.externalId, link.mode ?? "direct"])).toEqual([
			["dm:u-owner", "direct"],
			["g-chan", "mentions"],
		]);
	}, 60_000);

	it("WhatsApp: answers Meta's webhook check, refuses an unsigned delivery, links by code and replies", async () => {
		const { client, bot } = await accountWithBot(front, "Whats");
		await answering("Whats", ["*Sure*, done."]);
		expect(await (await fetch(`${front}/hooks/whatsapp?hub.mode=subscribe&hub.verify_token=wa-verify&hub.challenge=abc123`)).text()).toBe("abc123");
		expect((await fetch(`${front}/hooks/whatsapp?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=abc123`)).status).toBe(403);
		const deliver = async (text: string, id: string, signature?: string) => {
			const body = JSON.stringify({ entry: [{ changes: [{ value: { messages: [{ from: "15551234567", id, type: "text", text: { body: text } }] } }] }] });
			return fetch(`${front}/hooks/whatsapp`, {
				method: "POST",
				headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${signature ?? (await hmacHex("wa-secret", body))}` },
				body,
			});
		};
		expect((await deliver("hello", "w0", "00ff")).status).toBe(401);
		expect((await deliver(await code(client, "whatsapp", bot.id), "w1")).status).toBe(200);
		expect(sentTo("whatsapp", "15551234567")).toEqual([expect.stringMatching(/^Linked/)]);
		await deliver("Can you **confirm** the booking?", "w2");
		await expect.poll(() => userMessages("Whats"), { timeout: 20_000 }).toContain("Can you **confirm** the booking?");
		await expect.poll(() => sentTo("whatsapp", "15551234567"), { timeout: 20_000 }).toContain("*Sure*, done.");
		expect(apps.sent.findLast((one) => one.app === "whatsapp")?.body).toMatchObject({ messaging_product: "whatsapp", context: { message_id: "w2" } });
	}, 60_000);

	it("Teams: checks the Bot Framework's signature and service address, links a personal chat, and replies in markdown", async () => {
		const { client, bot } = await accountWithBot(front, "Teamy");
		await answering("Teamy", ["Here is **the plan**."]);
		const serviceUrl = `${apps.url}/teams/`;
		const activity = (text: string, id: string) => ({
			type: "message",
			id,
			text,
			serviceUrl,
			from: { id: "29:owner", aadObjectId: "aad-owner" },
			recipient: { id: "28:bot" },
			conversation: { id: "a:personal-1", conversationType: "personal" },
		});
		const post = async (body: unknown, claims: Record<string, unknown> = {}) =>
			fetch(`${front}/hooks/teams`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${await apps.sign({ iss: "https://api.botframework.com", aud: BOT_APP_ID, serviceurl: serviceUrl, ...claims })}`,
				},
				body: JSON.stringify(body),
			});
		expect((await post(activity("hi", "t0"), { aud: "someone-else" })).status).toBe(401);
		// A token for another service address than the message names.
		expect((await post(activity("hi", "t0"), { serviceurl: "https://evil.example/" })).status).toBe(401);
		expect((await fetch(`${front}/hooks/teams`, { method: "POST", body: JSON.stringify(activity("hi", "t0")) })).status).toBe(401);
		expect((await post(activity(await code(client, "teams", bot.id), "t1"))).status).toBe(200);
		expect(sentTo("teams", "a:personal-1")).toEqual([expect.stringMatching(/^Linked/)]);
		await post(activity("What's next?", "t2"));
		await expect.poll(() => sentTo("teams", "a:personal-1"), { timeout: 20_000 }).toContain("Here is **the plan**.");
		expect(apps.sent.findLast((one) => one.app === "teams")?.body).toMatchObject({ type: "message", textFormat: "markdown", replyToId: "t2" });
		const links = ((await (await client.get("/api/channels")).json()) as Channels).links;
		expect(links.find((link) => link.channel === "teams")?.externalId).toBe("user:aad-owner");
	}, 60_000);

	it("Google Chat: checks Google's signature for the project, links a direct message, and replies as the app", async () => {
		const { client, bot } = await accountWithBot(front, "Chatty");
		await answering("Chatty", ["Noted for Friday."]);
		const event = (text: string, id: string) => ({
			type: "MESSAGE",
			message: { name: `spaces/DM1/messages/${id}`, text, argumentText: text, sender: { name: "users/42", type: "HUMAN" } },
			space: { name: "spaces/DM1", type: "DM", spaceType: "DIRECT_MESSAGE" },
		});
		const post = async (body: unknown, claims: Record<string, unknown> = {}) =>
			fetch(`${front}/hooks/googlechat`, {
				method: "POST",
				headers: { "content-type": "application/json", authorization: `Bearer ${await apps.sign({ iss: "chat@system.gserviceaccount.com", aud: CHAT_AUDIENCE, ...claims })}` },
				body: JSON.stringify(body),
			});
		expect((await post(event("hi", "0"), { iss: "someone@example.com" })).status).toBe(401);
		expect((await post(event(await code(client, "googlechat", bot.id), "1"))).status).toBe(200);
		expect(sentTo("googlechat", "spaces/DM1")).toEqual([expect.stringMatching(/^Linked/)]);
		await post(event("Remind me on Friday", "2"));
		await expect.poll(() => sentTo("googlechat", "spaces/DM1"), { timeout: 20_000 }).toContain("Noted for Friday.");
	}, 60_000);

	it("Google Chat as a Workspace add-on: takes Google's token only for the project's add-on account", async () => {
		const { client, bot } = await accountWithBot(front, "Addon");
		await answering("Addon", ["Hello from the add-on."]);
		const event = (text: string, id: string) => ({
			chat: {
				user: { name: "users/77", type: "HUMAN" },
				messagePayload: {
					message: { name: `spaces/DM7/messages/${id}`, text, argumentText: text, sender: { name: "users/77", type: "HUMAN" } },
					space: { name: "spaces/DM7", spaceType: "DIRECT_MESSAGE" },
				},
			},
		});
		const post = async (body: unknown, email: string) =>
			fetch(`${front}/hooks/googlechat`, {
				method: "POST",
				headers: { "content-type": "application/json", authorization: `Bearer ${await apps.sign({ iss: "https://accounts.google.com", aud: ADDON_AUDIENCE, email, email_verified: true })}` },
				body: JSON.stringify(body),
			});
		// Anyone can have Google sign a token for our address; only the project's add-on account counts.
		expect((await post(event("hi", "0"), "someone@attacker.iam.gserviceaccount.com")).status).toBe(401);
		const addon = `service-${CHAT_AUDIENCE}@gcp-sa-gsuiteaddons.iam.gserviceaccount.com`;
		expect((await post(event(await code(client, "googlechat", bot.id), "1"), addon)).status).toBe(200);
		expect(sentTo("googlechat", "spaces/DM7")).toEqual([expect.stringMatching(/^Linked/)]);
		await post(event("Say hello", "2"), addon);
		await expect.poll(() => sentTo("googlechat", "spaces/DM7"), { timeout: 20_000 }).toContain("Hello from the add-on.");
	}, 60_000);

	it("iMessage: connects the owner's own server, takes only that account's codes, and replies through it", async () => {
		const { client, bot, accountId } = await accountWithBot(front, "Texty");
		await answering("Texty", ["Picked up the milk."]);
		expect((await client.put("/api/channels/imessage", { url: `${apps.url}/bb`, password: "wrong" })).status).toBe(400);
		const connected = (await (await client.put("/api/channels/imessage", { url: `${apps.url}/bb`, password: BLUEBUBBLES_PASSWORD })).json()) as { webhookUrl: string };
		expect(connected.webhookUrl).toMatch(new RegExp(`/hooks/imessage/${accountId}/[A-Za-z0-9_-]{30,}$`));
		expect(apps.webhooks).toContain(connected.webhookUrl);
		expect(((await (await client.get("/api/channels")).json()) as Channels).imessage).toEqual({ url: `${apps.url}/bb` });
		const hook = connected.webhookUrl.replace(/^https?:\/\/[^/]+/, front);
		const message = (text: string, guid: string) => ({
			type: "new-message",
			data: { guid, text, isFromMe: false, handle: { address: "+15557654321" }, chats: [{ guid: "iMessage;-;+15557654321", style: 45 }] },
		});
		const post = (url: string, body: unknown) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
		expect((await post(hook.replace(/\/[^/]+$/, "/wrong-secret"), message("hi", "x"))).status).toBe(401);
		// Another account's code, sent to this account's Apple ID, links nothing.
		const stranger = await accountWithBot(front, "Strange");
		await post(hook, message(await code(stranger.client, "discord", stranger.bot.id), "s1"));
		expect(((await (await stranger.client.get("/api/channels")).json()) as Channels).links).toEqual([]);
		await post(hook, message(await code(client, "imessage", bot.id), "i1"));
		await expect.poll(() => sentTo("imessage", "iMessage;-;+15557654321"), { timeout: 15_000 }).toContain("Send the link code shown in KnightCode Bots, Settings, Chat apps.");
		await expect.poll(() => sentTo("imessage", "iMessage;-;+15557654321"), { timeout: 15_000 }).toContain("Linked. Your messages here now go to your bot.");
		// The owner's own messages sent from the Mac are not messages to the bot.
		await post(hook, { type: "new-message", data: { ...message("note to self", "i2").data, isFromMe: true } });
		await post(hook, message("Did you get the milk?", "i3"));
		await expect.poll(() => sentTo("imessage", "iMessage;-;+15557654321"), { timeout: 20_000 }).toContain("Picked up the milk.");
		expect((await userMessages("Texty")).some((text) => text.includes("note to self"))).toBe(false);
		// Disconnecting forgets the server and its chats.
		expect((await client.delete("/api/channels/imessage")).status).toBe(200);
		const after = (await (await client.get("/api/channels")).json()) as Channels;
		expect(after.imessage).toBeUndefined();
		expect(after.links.filter((link) => link.channel === "imessage")).toEqual([]);
	}, 60_000);
});
