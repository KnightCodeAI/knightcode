// WhatsApp, through Meta's WhatsApp Cloud API: one KnightCode Bots number for everyone. Meta checks the webhook once
// with a verify token (GET) and signs every delivery with the app secret (X-Hub-Signature-256); replies go out from
// the number's id with the access token. WhatsApp has no bot groups here: every chat is the sender's own number.
import { hmacHex, sameSignature } from "@knightcode/bots-core/channels";
import {
	type ChannelDelivery,
	type ChannelLink,
	type ChannelOutbound,
	type ChannelSender,
	type ChatAppMessage,
	splitMarkdown,
} from "@knightcode/bots-core/channels";

export interface WhatsAppConfig {
	accessToken: string;
	phoneNumberId: string;
	appSecret: string;
	verifyToken: string;
	/** Tests: the Graph API's address. */
	apiUrl?: string;
}

const LIMIT = 4_096;

type Delivery = {
	entry?: {
		changes?: {
			value?: {
				messages?: { from: string; id: string; type: string; text?: { body?: string } }[];
				contacts?: { wa_id: string; profile?: { name?: string } }[];
			};
		}[];
	}[];
};

/** Markdown in WhatsApp's own marks: *bold*, _italic_, ~struck~, ```code```, links as "text (url)". */
export function toWhatsApp(markdown: string): string {
	return markdown
		.replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)")
		.replace(/\*\*([^*]+)\*\*/g, "*$1*")
		.replace(/__([^_]+)__/g, "*$1*")
		.replace(/~~([^~]+)~~/g, "~$1~")
		.replace(/^#{1,6}\s+(.+)$/gm, "*$1*")
		.replace(/^\s*[-*]\s+/gm, "• ");
}

export function whatsapp(config: WhatsAppConfig) {
	const api = `${config.apiUrl ?? "https://graph.facebook.com/v21.0"}/${config.phoneNumberId}/messages`;
	const send = (to: string, body: Record<string, unknown>) =>
		fetch(api, {
			method: "POST",
			headers: { authorization: `Bearer ${config.accessToken}`, "content-type": "application/json" },
			body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", to, ...body }),
		});

	const sender: ChannelSender = {
		async send(link: ChannelLink, message: ChannelOutbound): Promise<ChannelDelivery> {
			let first: string | undefined;
			for (const [index, piece] of (message.text.trim() ? splitMarkdown(message.text, LIMIT - 200) : []).entries()) {
				const response = await send(link.externalChat, {
					type: "text",
					text: { body: toWhatsApp(piece).slice(0, LIMIT), preview_url: true },
					...(index === 0 && message.replyTo ? { context: { message_id: message.replyTo } } : {}),
				});
				if (!response.ok) {
					// Outside the 24 hours after the person's last message, WhatsApp takes only approved templates.
					const error = ((await response.json().catch(() => ({}))) as { error?: { code?: number; message?: string } })
						.error;
					return {
						ok: false,
						error:
							error?.code === 131047
								? "WhatsApp only lets the bot answer within 24 hours of your last message"
								: `WhatsApp answered ${response.status}${error?.message ? `: ${error.message}` : ""}`,
						retryable: response.status >= 500 || response.status === 429,
					};
				}
				first ??= ((await response.json()) as { messages?: { id?: string }[] }).messages?.[0]?.id;
			}
			// Pictures need an upload and a media id; their text goes instead.
			for (const image of message.images ?? [])
				await send(link.externalChat, { type: "text", text: { body: image.fallback.slice(0, LIMIT) } }).catch(
					() => undefined,
				);
			return { ok: true, ...(first ? { messageId: first } : {}) };
		},
	};

	return {
		sender,
		notice: async (externalChat: string, text: string) => {
			await send(externalChat, { type: "text", text: { body: text.slice(0, LIMIT) } });
		},
		/** Meta's one-time check of the webhook: the challenge to echo, or undefined when the token is wrong. */
		challenge(query: URLSearchParams): string | undefined {
			return query.get("hub.mode") === "subscribe" && query.get("hub.verify_token") === config.verifyToken
				? (query.get("hub.challenge") ?? undefined)
				: undefined;
		},
		/** The text messages a genuine delivery carries; undefined when its signature is wrong (trust boundary). */
		async verify(request: Request): Promise<ChatAppMessage[] | undefined> {
			const raw = await request.text();
			const signature = (request.headers.get("x-hub-signature-256") ?? "").replace(/^sha256=/, "");
			if (!signature || !sameSignature(signature, await hmacHex(config.appSecret, raw))) return undefined;
			const delivery = JSON.parse(raw) as Delivery;
			const messages: ChatAppMessage[] = [];
			for (const entry of delivery.entry ?? [])
				for (const change of entry.changes ?? [])
					for (const message of change.value?.messages ?? []) {
						if (message.type !== "text" || !message.text?.body) continue;
						messages.push({
							channel: "whatsapp",
							externalChat: message.from,
							externalUser: message.from,
							text: message.text.body,
							messageId: message.id,
							group: false,
							directChat: message.from,
						});
					}
			return messages;
		},
	};
}

export type WhatsApp = ReturnType<typeof whatsapp>;
