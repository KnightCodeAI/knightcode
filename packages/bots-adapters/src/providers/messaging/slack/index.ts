// Slack (spec section 10): one distributed Slack app. "Add to Slack" installs it in a workspace through Slack's OAuth
// (the state names the account and is signed, so a callback can only finish an install the same account started);
// "Link DMs" routes the user's direct messages with the app to one bot. The app's bot token for a workspace is kept
// with the account's credentials as "slack:<team>". Copied from the Worker's channels/slack.ts (the sender, uploads,
// names) and channels/slack-install.ts; their edges changed from `env` and the user object to `SlackConfig`.
import { hmac, hmacVerify, randomToken } from "@knightcode/bots-core/auth";
import type {
	ChannelDelivery,
	ChannelLink,
	ChannelOutbound,
	ChannelSender,
	OutboundImage,
} from "@knightcode/bots-core/channels";
import { speakerLine, splitMarkdown, toSlackMrkdwn } from "@knightcode/bots-core/channels";

/** The Slack app (SLACK_CLIENT_ID, SLACK_CLIENT_SECRET, SLACK_SIGNING_SECRET), and in tests the emulator. */
export interface SlackConfig {
	clientId?: string;
	clientSecret?: string;
	signingSecret?: string;
	apiUrl?: string;
	oauthUrl?: string;
	/** Signs the install's state (SESSION_SECRET). */
	sessionSecret: string;
	appOrigin: string;
	/** The app's bot token for the account's install in `team`. */
	token(accountId: string, team: string): Promise<string | undefined>;
	/** Whether the install in `team` may post under another name (chat:write.customize); false when unknown. */
	canRename?(accountId: string, team: string): Promise<boolean>;
}

// files:write: chart pictures. A workspace installed before it was asked for gets charts as text until reinstalled.
// channels:read: a linked channel's name in Settings (shown by its id until reinstalled).
// reactions:read: routines on an emoji reaction (the reaction_added event is not sent without it).
// chat:write.customize: in a chat shared by the bots, each answer goes under its bot's name (until reinstalled, the
// name leads the message instead).
const SCOPES =
	"app_mentions:read,channels:history,channels:read,chat:write,chat:write.customize,files:write,im:history,im:write,reactions:read,users:read";
const STATE_TTL_MS = 10 * 60_000;

/** A finished install: the workspace, the account that started it, the app's token and the installing Slack user. */
export type SlackInstall =
	| { outcome: "installed"; accountId: string; team: string; token: string; scope?: string; ownerUserId?: string }
	| { outcome: "failed" | "expired" };

/** Slack over `config`. */
export function slack(config: SlackConfig) {
	const api = config.apiUrl ?? "https://slack.com/api";
	const callbackUrl = `${config.appOrigin}/auth/slack/callback`;

	/** One Web API read with the app's token for the account's install in `team`; the body when ok. */
	const read = async (accountId: string, team: string | undefined, path: string): Promise<unknown> => {
		const token = team ? await config.token(accountId, team) : undefined;
		if (!token) return undefined;
		const response = await fetch(`${api}/${path}`, { headers: { authorization: `Bearer ${token}` } }).catch(
			() => undefined,
		);
		const body = (await response?.json().catch(() => ({}))) as { ok?: boolean } | undefined;
		return body?.ok ? body : undefined;
	};

	const sender: ChannelSender = {
		async send(link: ChannelLink, message: ChannelOutbound): Promise<ChannelDelivery> {
			const [team] = link.externalChat.split(":");
			const token = await config.token(link.accountId, team!);
			if (!token) return { ok: false, error: "the Slack app is not installed for this workspace", retryable: false };
			const [channel] = (message.replyTo ?? "").split(":");
			const target = channel || link.externalChat.split(":")[1]!;
			// A bot speaking in a shared chat posts under its own name, where the install allows it; else its name leads.
			const renamed = message.speaker ? ((await config.canRename?.(link.accountId, team!)) ?? false) : false;
			const said = message.speaker && !renamed ? speakerLine(message.speaker, message.text) : message.text;
			const post = async (text: string) => {
				const response = await fetch(`${api}/chat.postMessage`, {
					method: "POST",
					headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
					body: JSON.stringify({ channel: target, text, ...(renamed ? { username: message.speaker } : {}) }),
				});
				return {
					status: response.status,
					body: (await response.json().catch(() => ({}))) as { ok?: boolean; error?: string; ts?: string },
				};
			};
			let ts: string | undefined;
			// A reply that is only a picture has no text to post first.
			// In order; Slack cuts a long message, so a long reply goes as several, each whole mrkdwn.
			for (const piece of said.trim() ? splitMarkdown(said, 3_500) : []) {
				const { status, body } = await post(toSlackMrkdwn(piece));
				if (!body.ok)
					return { ok: false, error: `Slack: ${body.error ?? status}`, retryable: status >= 500 || status === 429 };
				ts ??= body.ts;
			}
			for (const image of message.images ?? [])
				// An app installed before pictures were sent lacks the files:write permission: the data goes as text.
				if (!(await upload(api, token, target, image).catch(() => false))) await post(image.fallback);
			return { ok: true, ...(ts ? { messageId: ts } : {}) };
		},
	};

	return {
		sender,
		/** A channel's name for Settings; undefined when the app may not read it (installed before channels:read). */
		async channelName(accountId: string, externalChat: string): Promise<string | undefined> {
			const [team, channel] = externalChat.split(":");
			const body = (await read(accountId, team, `conversations.info?channel=${encodeURIComponent(channel ?? "")}`)) as
				{ channel?: { name?: string } } | undefined;
			return channel ? body?.channel?.name : undefined;
		},
		/** A person's name in the workspace (display name, else real name); undefined when it cannot be read. */
		async userName(accountId: string, team: string, user: string): Promise<string | undefined> {
			const body = (await read(accountId, team, `users.info?user=${encodeURIComponent(user)}`)) as
				{ user?: { real_name?: string; profile?: { display_name?: string } } } | undefined;
			return body?.user?.profile?.display_name || body?.user?.real_name || undefined;
		},
		/** Where "Add to Slack" sends the browser. Throws when the app is not set up. */
		async installUrl(accountId: string): Promise<string> {
			if (!config.clientId) throw new Error("Slack is not set up");
			const payload = `${accountId}.${Date.now() + STATE_TTL_MS}.${randomToken(12)}`;
			const url = new URL(`${config.oauthUrl ?? "https://slack.com"}/oauth/v2/authorize`);
			url.searchParams.set("client_id", config.clientId);
			url.searchParams.set("scope", SCOPES);
			url.searchParams.set("redirect_uri", callbackUrl);
			url.searchParams.set("state", `${payload}.${await hmac(config.sessionSecret, `slack:${payload}`)}`);
			return url.href;
		},
		/** Slack's redirect back: checks the signed state and trades the code (trust boundary: the query). */
		async completeInstall(query: { state?: string; code?: string }): Promise<SlackInstall> {
			const parts = (query.state ?? "").split(".");
			if (parts.length !== 4 || !query.code) return { outcome: "failed" };
			const [accountId, expires, nonce, signature] = parts as [string, string, string, string];
			if (
				!(await hmacVerify(config.sessionSecret, `slack:${accountId}.${expires}.${nonce}`, signature)) ||
				Number(expires) < Date.now()
			)
				return { outcome: "expired" };
			const response = await fetch(`${api}/oauth.v2.access`, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					client_id: config.clientId ?? "",
					client_secret: config.clientSecret ?? "",
					code: query.code,
					redirect_uri: callbackUrl,
				}),
			});
			const body = (await response.json().catch(() => ({}))) as {
				ok?: boolean;
				access_token?: string;
				scope?: string;
				team?: { id?: string };
				authed_user?: { id?: string };
			};
			if (!body.ok || !body.access_token || !body.team?.id) return { outcome: "failed" };
			return {
				outcome: "installed",
				accountId,
				team: body.team.id,
				token: body.access_token,
				...(body.scope ? { scope: body.scope } : {}),
				...(body.authed_user?.id ? { ownerUserId: body.authed_user.id } : {}),
			};
		},
	};
}

export type Slack = ReturnType<typeof slack>;

/** Slack's upload in three steps: ask for an upload address, send the bytes there, then share the file in the conversation. */
async function upload(api: string, token: string, channel: string, image: OutboundImage): Promise<boolean> {
	const headers = { authorization: `Bearer ${token}` };
	const asked = await fetch(`${api}/files.getUploadURLExternal`, {
		method: "POST",
		headers: { ...headers, "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({ filename: image.name, length: String(image.png.length) }),
	});
	const slot = (await asked.json().catch(() => ({}))) as { ok?: boolean; upload_url?: string; file_id?: string };
	if (!slot.ok || !slot.upload_url || !slot.file_id) return false;
	const stored = await fetch(slot.upload_url, {
		method: "POST",
		headers: { "content-type": "application/octet-stream" },
		body: image.png as BodyInit,
	});
	if (!stored.ok) return false;
	const shared = await fetch(`${api}/files.completeUploadExternal`, {
		method: "POST",
		headers: { ...headers, "content-type": "application/json; charset=utf-8" },
		body: JSON.stringify({ files: [{ id: slot.file_id, title: image.alt.slice(0, 200) }], channel_id: channel }),
	});
	return ((await shared.json().catch(() => ({}))) as { ok?: boolean }).ok === true;
}
