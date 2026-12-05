// Reading Slack's event deliveries: the request's signature, the owner's direct messages with the app, and posts in
// the public channels it is in. Copied from the Worker's channels/slack.ts (slackDirectMessages, slackChannelMessages)
// and routines/slack-events.ts (verifySlack, with hmacHex and sameSignature from routines/triggers.ts); the routines
// topic reads its Slack events with the same check.
import type { InboundMessage } from "./contract.ts";

const WINDOW_SECONDS = 5 * 60;

type SlackEventBody = {
	type?: string;
	team_id?: string;
	/** The app the delivery is for: a post by it (under a bot's name) is its own. */
	api_app_id?: string;
	authorizations?: { user_id?: string }[];
	event?: {
		type?: string;
		channel_type?: string;
		channel?: string;
		user?: string;
		text?: string;
		ts?: string;
		bot_id?: string;
		subtype?: string;
		username?: string;
		app_id?: string;
		bot_profile?: { name?: string; app_id?: string };
	};
};

/** Verifies Slack's v0 signature over the raw body; the body when genuine. */
export async function verifySlack(
	request: Request,
	secret: string | undefined,
	now = Date.now(),
): Promise<string | undefined> {
	const timestamp = request.headers.get("x-slack-request-timestamp") ?? "";
	const signature = request.headers.get("x-slack-signature") ?? "";
	if (!secret || !signature.startsWith("v0=") || !/^\d+$/.test(timestamp)) return undefined;
	if (Math.abs(now / 1000 - Number(timestamp)) > WINDOW_SECONDS) return undefined;
	const body = await request.text();
	return sameSignature(signature.slice(3), await hmacHex(secret, `v0:${timestamp}:${body}`)) ? body : undefined;
}

/** Constant-time comparison of two signatures. */
export function sameSignature(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
}

/** HMAC-SHA256 of `message`, as lowercase hex. */
export async function hmacHex(secret: string, message: string): Promise<string> {
	const key = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)));
	return [...signature].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The DMs in an already-verified Slack event body (the endpoint verifies once for every use). */
export function slackDirectMessages(raw: string): InboundMessage[] {
	const body = JSON.parse(raw) as SlackEventBody;
	const event = body.event;
	// Only people's direct messages: not the app's own posts, edits or joins.
	if (body.type !== "event_callback" || !body.team_id || event?.type !== "message" || event.channel_type !== "im")
		return [];
	if (event.bot_id || event.subtype || !event.user || !event.text) return [];
	return [
		{
			channel: "slack",
			externalChat: `${body.team_id}:${event.user}`,
			externalUser: event.user,
			text: event.text,
			// The DM channel and the message's timestamp: where and to what a reply goes.
			messageId: `${event.channel}:${event.ts}`,
		},
	];
}

/**
 * Posts in public channels the app is in: people's and other bots' (a bot is named "bot:<name>"), never the app's
 * own. Each says whether it mentions the app. A channel is "<team>:<channel>", as a DM is "<team>:<user>".
 */
export function slackChannelMessages(raw: string): InboundMessage[] {
	const body = JSON.parse(raw) as SlackEventBody;
	const event = body.event;
	if (body.type !== "event_callback" || !body.team_id || event?.type !== "message" || event.channel_type !== "channel")
		return [];
	// Edits, joins and the like are not posts; a bot's post is.
	if ((event.subtype && event.subtype !== "bot_message") || !event.channel || !event.text) return [];
	const self = body.authorizations?.[0]?.user_id;
	if (self && event.user === self) return [];
	// A bot's reply goes out under the bot's name, from this same app: never heard again as someone's post.
	const app = event.app_id ?? event.bot_profile?.app_id;
	if (app && app === body.api_app_id) return [];
	const author = event.bot_id ? `bot:${event.bot_profile?.name ?? event.username ?? event.bot_id}` : (event.user ?? "");
	const mentioned = !!self && event.text.includes(`<@${self}>`);
	// The app's own mention is how the message reached the bot, not part of what was said.
	const text = self
		? event.text
				.replaceAll(`<@${self}>`, "")
				.replace(/\s{2,}/g, " ")
				.trim()
		: event.text;
	return [
		{
			channel: "slack",
			externalChat: `${body.team_id}:${event.channel}`,
			externalUser: author,
			text,
			messageId: `${event.channel}:${event.ts}`,
			mentioned,
		},
	];
}
