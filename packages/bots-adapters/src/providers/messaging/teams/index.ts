// Microsoft Teams, through the Bot Framework: one KnightCode Bots app for everyone (TEAMS_APP_ID, TEAMS_APP_PASSWORD).
// Teams posts each message to /hooks/teams with a token the Bot Framework signed; replies go back to the
// conversation at the service address the message came from, with the app's own token. A personal chat is keyed by
// the person (`user:<id>`); a group chat or a team channel by its conversation, where the app hears only mentions.
import {
	type ChannelDelivery,
	type ChannelLink,
	type ChannelOutbound,
	type ChannelSender,
	type ChatAppMessage,
	chatAddress,
	splitMarkdown,
} from "@knightcode/bots-core/channels";
import type { Database } from "@knightcode/bots-ports";
import { bearerToken, cachedToken, verifyJwt } from "../jwt.ts";

export interface TeamsConfig {
	appId: string;
	appPassword: string;
	/** A single-tenant app's tenant; multi-tenant apps leave it out. */
	tenantId?: string;
	/** Tests: the Bot Framework's OpenID configuration and token addresses. */
	openIdUrl?: string;
	tokenUrl?: string;
}

const LIMIT = 25_000;

type Activity = {
	type: string;
	id: string;
	text?: string;
	serviceUrl: string;
	from: { id: string; aadObjectId?: string; name?: string };
	recipient: { id: string };
	conversation: { id: string; conversationType?: string; name?: string; tenantId?: string };
	entities?: { type: string; mentioned?: { id: string } }[];
	channelData?: { team?: { name?: string }; channel?: { name?: string } };
};

export function teams(config: TeamsConfig, database: Database) {
	const openIdUrl = config.openIdUrl ?? "https://login.botframework.com/v1/.well-known/openidconfiguration";
	let openId: Promise<{ issuer: string; jwks_uri: string }> | undefined;
	const discovery = () =>
		(openId ??= fetch(openIdUrl)
			.then((response) => response.json() as Promise<{ issuer: string; jwks_uri: string }>)
			.catch((error: unknown) => {
				openId = undefined;
				throw error;
			}));
	const token = cachedToken(async () => {
		const url =
			config.tokenUrl ?? `https://login.microsoftonline.com/${config.tenantId ?? "botframework.com"}/oauth2/v2.0/token`;
		const response = await fetch(url, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "client_credentials",
				client_id: config.appId,
				client_secret: config.appPassword,
				scope: "https://api.botframework.com/.default",
			}),
		});
		if (!response.ok) throw new Error(`Teams sign-in answered ${response.status}`);
		const body = (await response.json()) as { access_token: string; expires_in: number };
		return { token: body.access_token, expiresIn: body.expires_in };
	});

	const post = async (externalChat: string, body: Record<string, unknown>) => {
		const address = await chatAddress<{ serviceUrl: string; conversationId: string }>(database, "teams", externalChat);
		if (!address) throw new Error("Teams has not been heard from in this chat yet");
		return fetch(
			`${address.serviceUrl.replace(/\/?$/, "/")}v3/conversations/${encodeURIComponent(address.conversationId)}/activities`,
			{
				method: "POST",
				headers: { authorization: `Bearer ${await token()}`, "content-type": "application/json" },
				body: JSON.stringify({ type: "message", ...body }),
			},
		);
	};

	const sender: ChannelSender = {
		async send(link: ChannelLink, message: ChannelOutbound): Promise<ChannelDelivery> {
			let first: string | undefined;
			try {
				for (const [index, piece] of (message.text.trim() ? splitMarkdown(message.text, LIMIT) : []).entries()) {
					const response = await post(link.externalChat, {
						text: piece,
						textFormat: "markdown",
						...(index === 0 && message.replyTo ? { replyToId: message.replyTo } : {}),
					});
					if (!response.ok)
						return {
							ok: false,
							error: `Teams answered ${response.status}`,
							retryable: response.status >= 500 || response.status === 429,
						};
					first ??= ((await response.json().catch(() => ({}))) as { id?: string }).id;
				}
				for (const image of message.images ?? [])
					await post(link.externalChat, {
						text: image.alt,
						attachments: [
							{
								contentType: "image/png",
								contentUrl: `data:image/png;base64,${Buffer.from(image.png).toString("base64")}`,
								name: image.name,
							},
						],
					}).catch(() => undefined);
			} catch (error) {
				return { ok: false, error: error instanceof Error ? error.message : String(error), retryable: true };
			}
			return { ok: true, ...(first ? { messageId: first } : {}) };
		},
	};

	return {
		sender,
		notice: async (externalChat: string, text: string) => {
			await post(externalChat, { text });
		},
		/** The message a genuine request carries; undefined when its token is not the Bot Framework's (trust boundary). */
		async verify(request: Request): Promise<ChatAppMessage[] | undefined> {
			const raw = await request.text();
			const activity = JSON.parse(raw || "{}") as Activity;
			const claims = await verifyJwt(bearerToken(request.headers.get("authorization")), {
				jwksUrl: async () => (await discovery()).jwks_uri,
				issuers: [(await discovery()).issuer],
				audiences: [config.appId],
			});
			// The token names the service address it may be answered at: a forged one in the body is refused.
			if (
				!claims ||
				(claims.serviceurl !== undefined &&
					String(claims.serviceurl).replace(/\/$/, "") !== activity.serviceUrl?.replace(/\/$/, ""))
			)
				return undefined;
			if (activity.type !== "message" || !activity.text) return [];
			const group =
				activity.conversation.conversationType !== undefined && activity.conversation.conversationType !== "personal";
			const person = `user:${activity.from.aadObjectId ?? activity.from.id}`;
			// A channel thread's replies share the channel's conversation.
			const conversationId = group ? activity.conversation.id.split(";")[0]! : activity.conversation.id;
			const mentioned = (activity.entities ?? []).some(
				(entity) => entity.type === "mention" && entity.mentioned?.id === activity.recipient.id,
			);
			return [
				{
					channel: "teams",
					externalChat: group ? conversationId : person,
					externalUser: person,
					text: activity.text
						.replace(/<at>[^<]*<\/at>/g, "")
						.replace(/<[^>]+>/g, "")
						.trim(),
					messageId: activity.id,
					group,
					directChat: person,
					address: { serviceUrl: activity.serviceUrl, conversationId },
					...(group
						? {
								mentioned,
								...(activity.conversation.name || activity.channelData?.channel?.name
									? { title: activity.conversation.name ?? activity.channelData!.channel!.name! }
									: {}),
							}
						: {}),
				},
			];
		},
	};
}

export type Teams = ReturnType<typeof teams>;
