// Tests only. Stand-ins for the chat apps linked by a code, on one local server: the platforms' signing keys and token
// endpoints (Bot Framework, Google), the send APIs of Discord, WhatsApp, Teams and Google Chat, Discord's gateway (a
// WebSocket that delivers what a test pushes), and a BlueBubbles server. Every message sent is kept for the test.
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";

export interface Sent {
	app: "discord" | "whatsapp" | "teams" | "googlechat" | "imessage";
	/** Where it went: a Discord channel, a WhatsApp number, a Teams conversation, a Chat space, an iMessage chat. */
	to: string;
	text: string;
	body: Record<string, unknown>;
}

const read = (request: IncomingMessage) =>
	new Promise<string>((resolve) => {
		let body = "";
		request.on("data", (chunk) => (body += chunk));
		request.on("end", () => resolve(body));
	});

export const BOT_APP_ID = "test-teams-app";
export const CHAT_AUDIENCE = "123456789012";
/** A Workspace add-on's requests are signed for its endpoint's address. */
export const ADDON_AUDIENCE = "https://bots.test/hooks/googlechat";
export const DISCORD_BOT_ID = "900000000000000001";
export const BLUEBUBBLES_PASSWORD = "bb-test-password";

export async function startChatApps() {
	const keys = (await crypto.subtle.generateKey(
		{ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
		true,
		["sign", "verify"],
	)) as CryptoKeyPair;
	const jwk = { ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid: "test-key", alg: "RS256", use: "sig" };
	// The Google service account's own key, which the app signs its token requests with.
	const account = (await crypto.subtle.generateKey(
		{ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
		true,
		["sign", "verify"],
	)) as CryptoKeyPair;
	const pkcs8 = Buffer.from(await crypto.subtle.exportKey("pkcs8", account.privateKey)).toString("base64");
	const sent: Sent[] = [];
	const webhooks: string[] = [];
	const tokens: string[] = [];
	let origin = "";
	const json = (response: import("node:http").ServerResponse, status: number, body: unknown) =>
		response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

	const server = createServer(async (request, response) => {
		const url = new URL(request.url ?? "/", origin);
		const path = url.pathname;
		const body = request.method === "POST" ? await read(request) : "";
		const parsed = () => (body ? (JSON.parse(body) as Record<string, unknown>) : {});
		if (path === "/jwks") return json(response, 200, { keys: [jwk] });
		if (path === "/openid") return json(response, 200, { issuer: "https://api.botframework.com", jwks_uri: `${origin}/jwks` });
		if (path === "/token") {
			tokens.push(body);
			return json(response, 200, { access_token: `token-${tokens.length}`, expires_in: 3600 });
		}
		// Discord REST.
		if (path === "/discord/users/@me/channels") return json(response, 200, { id: `dmchan-${(parsed() as { recipient_id: string }).recipient_id}` });
		const discordPost = /^\/discord\/channels\/([^/]+)\/messages$/.exec(path);
		if (discordPost) {
			const message = parsed() as { content?: string };
			sent.push({ app: "discord", to: discordPost[1]!, text: message.content ?? "", body: message });
			return json(response, 200, { id: `dmsg-${sent.length}` });
		}
		// WhatsApp Cloud API.
		const wa = /^\/graph\/([^/]+)\/messages$/.exec(path);
		if (wa) {
			const message = parsed() as { to: string; text?: { body?: string } };
			sent.push({ app: "whatsapp", to: message.to, text: message.text?.body ?? "", body: message });
			return json(response, 200, { messages: [{ id: `wamid.${sent.length}` }] });
		}
		// Teams (Bot Framework connector).
		const teams = /^\/teams\/v3\/conversations\/([^/]+)\/activities$/.exec(path);
		if (teams) {
			if (!request.headers.authorization?.startsWith("Bearer token-")) return json(response, 401, {});
			const activity = parsed() as { text?: string };
			sent.push({ app: "teams", to: decodeURIComponent(teams[1]!), text: activity.text ?? "", body: activity });
			return json(response, 200, { id: `act-${sent.length}` });
		}
		// Google Chat API.
		const chat = /^\/chat\/v1\/(spaces\/[^/]+)\/messages$/.exec(path);
		if (chat) {
			if (!request.headers.authorization?.startsWith("Bearer token-")) return json(response, 401, {});
			const message = parsed() as { text?: string };
			sent.push({ app: "googlechat", to: chat[1]!, text: message.text ?? "", body: message });
			return json(response, 200, { name: `${chat[1]}/messages/m${sent.length}` });
		}
		// BlueBubbles.
		if (path.startsWith("/bb/api/v1/")) {
			if (url.searchParams.get("password") !== BLUEBUBBLES_PASSWORD) return json(response, 401, { message: "Unauthorized" });
			if (path === "/bb/api/v1/ping") return json(response, 200, { status: 200, message: "pong" });
			if (path === "/bb/api/v1/webhook") {
				webhooks.push((parsed() as { url: string }).url);
				return json(response, 200, { status: 200 });
			}
			if (path === "/bb/api/v1/message/text") {
				const message = parsed() as { chatGuid: string; message: string };
				sent.push({ app: "imessage", to: message.chatGuid, text: message.message, body: message });
				return json(response, 200, { status: 200 });
			}
		}
		return json(response, 404, { error: "not found" });
	});
	const gateway = new WebSocketServer({ noServer: true });
	const sockets = new Set<WebSocket>();
	let sequence = 0;
	server.on("upgrade", (request, socket, head) =>
		gateway.handleUpgrade(request, socket, head, (ws) => {
			sockets.add(ws);
			ws.on("close", () => sockets.delete(ws));
			ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 }, s: null, t: null }));
			ws.on("message", (raw) => {
				const payload = JSON.parse(String(raw)) as { op: number };
				if (payload.op === 1) ws.send(JSON.stringify({ op: 11, d: null, s: null, t: null }));
				if (payload.op === 2)
					ws.send(
						JSON.stringify({
							op: 0,
							t: "READY",
							s: ++sequence,
							d: { session_id: "s1", resume_gateway_url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`, user: { id: DISCORD_BOT_ID } },
						}),
					);
			});
		}),
	);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

	/** A token the platform's key signed. */
	const sign = async (claims: Record<string, unknown>) => {
		const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
		const now = Math.floor(Date.now() / 1000);
		const unsigned = `${part({ alg: "RS256", kid: "test-key", typ: "JWT" })}.${part({ iat: now, nbf: now - 5, exp: now + 600, ...claims })}`;
		const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keys.privateKey, new TextEncoder().encode(unsigned));
		return `${unsigned}.${Buffer.from(signature).toString("base64url")}`;
	};

	return {
		url: origin,
		sent,
		webhooks,
		sign,
		/** Settings for each app, pointed at this server. */
		settings: {
			discord: { token: "discord-test-token", apiUrl: `${origin}/discord`, gatewayUrl: `ws://127.0.0.1:${(server.address() as AddressInfo).port}` },
			whatsapp: { accessToken: "wa-token", phoneNumberId: "15550001", appSecret: "wa-secret", verifyToken: "wa-verify", apiUrl: `${origin}/graph` },
			teams: { appId: BOT_APP_ID, appPassword: "teams-password", openIdUrl: `${origin}/openid`, tokenUrl: `${origin}/token` },
			googleChat: {
				audiences: [CHAT_AUDIENCE, ADDON_AUDIENCE],
				projectNumber: CHAT_AUDIENCE,
				googleJwksUrl: `${origin}/jwks`,
				serviceAccount: { client_email: "bots@test.iam.gserviceaccount.com", private_key: `-----BEGIN PRIVATE KEY-----\n${pkcs8}\n-----END PRIVATE KEY-----\n` },
				jwksUrl: `${origin}/jwks`,
				apiUrl: `${origin}/chat/v1`,
				tokenUrl: `${origin}/token`,
			},
		},
		/** Delivers a Discord message over the gateway, as Discord does. */
		discordMessage(message: Record<string, unknown>) {
			for (const socket of sockets) socket.send(JSON.stringify({ op: 0, t: "MESSAGE_CREATE", s: ++sequence, d: message }));
		},
		gatewayConnections: () => sockets.size,
		async close() {
			for (const socket of sockets) socket.terminate();
			gateway.close();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}
