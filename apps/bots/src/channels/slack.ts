// Slack (spec section 10): one distributed Slack app. "Add to Slack" installs it in a workspace (its bot token is kept
// with the account's credentials as "slack:<team>"); "Link DMs" routes the user's direct messages with the app to one
// bot. Requests are verified with the signing secret, as the routine triggers' are.
import type { Env } from "../env.ts";
import { verifySlack } from "../routines/slack-events.ts";
import type { ChannelAdapter, ChannelDelivery, ChannelLink, ChannelOutbound, InboundMessage } from "./contract.ts";
import { splitMarkdown, toSlackMrkdwn } from "./format.ts";
import type { OutboundImage } from "../charts/render.ts";

type SlackEventBody = {
	type?: string;
	team_id?: string;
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
		bot_profile?: { name?: string };
	};
};

/**
 * Posts in public channels the app is in: people's and other bots' (a bot is named "bot:<name>"), never the app's
 * own. Each says whether it mentions the app. A channel is "<team>:<channel>", as a DM is "<team>:<user>".
 */
export function slackChannelMessages(raw: string): InboundMessage[] {
	const body = JSON.parse(raw) as SlackEventBody;
	const event = body.event;
	if (body.type !== "event_callback" || !body.team_id || event?.type !== "message" || event.channel_type !== "channel") return [];
	// Edits, joins and the like are not posts; a bot's post is.
	if ((event.subtype && event.subtype !== "bot_message") || !event.channel || !event.text) return [];
	const self = body.authorizations?.[0]?.user_id;
	if (self && event.user === self) return [];
	const author = event.bot_id ? `bot:${event.bot_profile?.name ?? event.username ?? event.bot_id}` : (event.user ?? "");
	const mentioned = !!self && event.text.includes(`<@${self}>`);
	// The app's own mention is how the message reached the bot, not part of what was said.
	const text = self ? event.text.replaceAll(`<@${self}>`, "").replace(/\s{2,}/g, " ").trim() : event.text;
	return [{ channel: "slack", externalChat: `${body.team_id}:${event.channel}`, externalUser: author, text, messageId: `${event.channel}:${event.ts}`, mentioned }];
}

/** A channel's name for Settings; undefined when the app may not read it (installed before channels:read). */
export async function slackChannelName(env: Env, accountId: string, externalChat: string): Promise<string | undefined> {
	const [team, channel] = externalChat.split(":");
	const body = (await slackRead(env, accountId, team, `conversations.info?channel=${encodeURIComponent(channel ?? "")}`)) as { channel?: { name?: string } } | undefined;
	return channel ? body?.channel?.name : undefined;
}

/** A person's name in the workspace (display name, else real name); undefined when it cannot be read. */
export async function slackUserName(env: Env, accountId: string, team: string, user: string): Promise<string | undefined> {
	const body = (await slackRead(env, accountId, team, `users.info?user=${encodeURIComponent(user)}`)) as
		| { user?: { real_name?: string; profile?: { display_name?: string } } }
		| undefined;
	return body?.user?.profile?.display_name || body?.user?.real_name || undefined;
}

/** One Slack Web API read with the app's token for the account's install in `team`; the body when ok. */
async function slackRead(env: Env, accountId: string, team: string | undefined, path: string): Promise<unknown> {
	const credential = (await env.USER.get(env.USER.idFromName(accountId)).credentialRead(`slack:${team}`)) as { key?: string } | undefined;
	if (!credential?.key || !team) return undefined;
	const response = await fetch(`${env.SLACK_API_URL ?? "https://slack.com/api"}/${path}`, { headers: { authorization: `Bearer ${credential.key}` } }).catch(() => undefined);
	const body = (await response?.json().catch(() => ({}))) as { ok?: boolean } | undefined;
	return body?.ok ? body : undefined;
}

/** The DMs in an already-verified Slack event body (the trigger endpoint verifies once for both uses). */
export function slackDirectMessages(raw: string): InboundMessage[] {
	const body = JSON.parse(raw) as SlackEventBody;
	const event = body.event;
	// Only people's direct messages: not the app's own posts, edits or joins.
	if (body.type !== "event_callback" || !body.team_id || event?.type !== "message" || event.channel_type !== "im") return [];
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

/** Slack's upload in three steps: ask for an upload address, send the bytes there, then share the file in the conversation. */
async function uploadToSlack(api: string, token: string, channel: string, image: OutboundImage): Promise<boolean> {
	const headers = { authorization: `Bearer ${token}` };
	const asked = await fetch(`${api}/files.getUploadURLExternal`, {
		method: "POST",
		headers: { ...headers, "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({ filename: image.name, length: String(image.png.length) }),
	});
	const slot = (await asked.json().catch(() => ({}))) as { ok?: boolean; upload_url?: string; file_id?: string };
	if (!slot.ok || !slot.upload_url || !slot.file_id) return false;
	const stored = await fetch(slot.upload_url, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: image.png as BodyInit });
	if (!stored.ok) return false;
	const shared = await fetch(`${api}/files.completeUploadExternal`, {
		method: "POST",
		headers: { ...headers, "content-type": "application/json; charset=utf-8" },
		body: JSON.stringify({ files: [{ id: slot.file_id, title: image.alt.slice(0, 200) }], channel_id: channel }),
	});
	return ((await shared.json().catch(() => ({}))) as { ok?: boolean }).ok === true;
}

export const slackChannel: ChannelAdapter = {
	id: "slack",
	async verify(request, env) {
		const raw = await verifySlack(request, env.SLACK_SIGNING_SECRET);
		return raw === undefined ? undefined : slackDirectMessages(raw);
	},
	async send(env: Env, link: ChannelLink, message: ChannelOutbound): Promise<ChannelDelivery> {
		const [team] = link.externalChat.split(":");
		const user = env.USER.get(env.USER.idFromName(link.accountId));
		const credential = (await user.credentialRead(`slack:${team}`)) as { type: string; key?: string } | undefined;
		if (!credential?.key) return { ok: false, error: "the Slack app is not installed for this workspace", retryable: false };
		const [channel] = (message.replyTo ?? "").split(":");
		const target = channel || link.externalChat.split(":")[1]!;
		const api = env.SLACK_API_URL ?? "https://slack.com/api";
		const post = async (text: string) => {
			const response = await fetch(`${api}/chat.postMessage`, {
				method: "POST",
				headers: { authorization: `Bearer ${credential.key}`, "content-type": "application/json; charset=utf-8" },
				body: JSON.stringify({ channel: target, text }),
			});
			return { status: response.status, body: (await response.json().catch(() => ({}))) as { ok?: boolean; error?: string; ts?: string } };
		};
		let ts: string | undefined;
		// A reply that is only a picture has no text to post first.
		// In order; Slack cuts a long message, so a long reply goes as several, each whole mrkdwn.
		for (const piece of message.text.trim() ? splitMarkdown(message.text, 3_500) : []) {
			const { status, body } = await post(toSlackMrkdwn(piece));
			if (!body.ok) return { ok: false, error: `Slack: ${body.error ?? status}`, retryable: status >= 500 || status === 429 };
			ts ??= body.ts;
		}
		for (const image of message.images ?? [])
			// An app installed before pictures were sent lacks the files:write permission: the data goes as text.
			if (!(await uploadToSlack(api, credential.key, target, image).catch(() => false))) await post(image.fallback);
		return { ok: true, ...(ts ? { messageId: ts } : {}) };
	},
};
