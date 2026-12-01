// Development only: the chat-apps emulator kept running for checking chat apps by hand, with a control port to push a
// Discord message, sign a platform token and read what was sent. Writes the env the API needs to `out`.
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
import { startChatApps } from "./chat-apps-emulator.ts";

const out = process.argv[2]!;
const apps = await startChatApps();
const control = createServer(async (request, response) => {
	let body = "";
	for await (const chunk of request) body += chunk;
	const url = new URL(request.url ?? "/", "http://x");
	if (url.pathname === "/discord") apps.discordMessage(JSON.parse(body));
	if (url.pathname === "/sign") return response.end(await apps.sign(JSON.parse(body)));
	response.setHeader("content-type", "application/json");
	response.end(JSON.stringify({ sent: apps.sent, webhooks: apps.webhooks, gateway: apps.gatewayConnections() }));
});
await new Promise<void>((resolve) => control.listen(0, "127.0.0.1", resolve));
const s = apps.settings;
writeFileSync(
	out,
	JSON.stringify({
		control: `http://127.0.0.1:${(control.address() as { port: number }).port}`,
		url: apps.url,
		env: {
			DISCORD_BOT_TOKEN: s.discord.token,
			DISCORD_API_URL: s.discord.apiUrl,
			DISCORD_GATEWAY_URL: s.discord.gatewayUrl,
			WHATSAPP_ACCESS_TOKEN: s.whatsapp.accessToken,
			WHATSAPP_PHONE_NUMBER_ID: s.whatsapp.phoneNumberId,
			WHATSAPP_APP_SECRET: s.whatsapp.appSecret,
			WHATSAPP_VERIFY_TOKEN: s.whatsapp.verifyToken,
			WHATSAPP_API_URL: s.whatsapp.apiUrl,
			TEAMS_APP_ID: s.teams.appId,
			TEAMS_APP_PASSWORD: s.teams.appPassword,
			TEAMS_OPENID_URL: s.teams.openIdUrl,
			TEAMS_TOKEN_URL: s.teams.tokenUrl,
			GOOGLE_CHAT_AUDIENCE: s.googleChat.audiences.join(","),
			GOOGLE_CHAT_SERVICE_ACCOUNT: JSON.stringify(s.googleChat.serviceAccount),
			GOOGLE_CHAT_JWKS_URL: s.googleChat.jwksUrl,
			GOOGLE_CHAT_API_URL: s.googleChat.apiUrl,
			GOOGLE_CHAT_TOKEN_URL: s.googleChat.tokenUrl,
		},
	}),
);
console.log("[chat-apps] ready");
await new Promise(() => undefined);
