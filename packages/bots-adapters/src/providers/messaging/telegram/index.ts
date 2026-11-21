// Telegram (spec section 10): one KnightCode Bots Telegram bot for everyone. Its webhook carries the secret token set
// when the webhook was registered; a chat is linked to a user's bot with a code from Settings, then its messages reach
// that bot's thread and the bot's replies go back to it. Copied from the Worker's channels/telegram.ts; its edge
// changed from `env` to `TelegramConfig`.
import { safeEqual } from "@knightcode/bots-core/auth";
import {
	type ChannelDelivery,
	type ChannelLink,
	type ChannelOutbound,
	type ChannelSender,
	type InboundMessage,
	splitMarkdown,
	toTelegramHtml,
} from "@knightcode/bots-core/channels";

/** The bot's token (TELEGRAM_BOT_TOKEN), the webhook's secret (TELEGRAM_WEBHOOK_SECRET), and in tests the emulator. */
export interface TelegramConfig {
	token: string;
	webhookSecret: string;
	apiUrl?: string;
}

const LIMIT = 4_096;
/** Markdown per message: HTML tags and escapes make the sent text longer than the Markdown. */
const MARKDOWN_LIMIT = 3_500;

type Message = {
	message_id: number;
	chat: { id: number; type: string; title?: string };
	from?: { id: number };
	text?: string;
	entities?: { type: string; offset: number; length: number }[];
	reply_to_message?: { from?: { id: number } };
};
type Update = { message?: Message };

/** Telegram over `config`: reading its webhook, sending to chats, and notices outside a bot's thread. */
export function telegram(config: TelegramConfig) {
	const api = (method: string) => `${config.apiUrl ?? "https://api.telegram.org"}/bot${config.token}/${method}`;
	let username: Promise<string | undefined> | undefined;

	/** A group message meant for the bot: it names the bot (`@bot`, `/command@bot`) or replies to one of its messages. */
	const addressed = async (message: Message): Promise<boolean> => {
		if (message.reply_to_message?.from && String(message.reply_to_message.from.id) === config.token.split(":")[0])
			return true;
		const name = await (username ??= fetch(api("getMe"))
			.then(async (response) =>
				((await response.json()) as { result?: { username?: string } }).result?.username?.toLowerCase(),
			)
			.catch(() => undefined));
		if (!name) username = undefined;
		return (message.entities ?? []).some(
			(entity) =>
				(entity.type === "mention" || entity.type === "bot_command") &&
				message
					.text!.slice(entity.offset, entity.offset + entity.length)
					.toLowerCase()
					.endsWith(`@${name}`),
		);
	};

	const sender: ChannelSender = {
		async send(link: ChannelLink, message: ChannelOutbound): Promise<ChannelDelivery> {
			let first: string | undefined;
			// A reply that is only a picture has no text to send first.
			// In order, one message at a time; each piece is whole Markdown, so its formatting and links survive the split.
			for (const [index, piece] of (message.text.trim() ? splitMarkdown(message.text, MARKDOWN_LIMIT) : []).entries()) {
				const sendPiece = (html: boolean) =>
					fetch(api("sendMessage"), {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({
							chat_id: link.externalChat,
							text: html ? toTelegramHtml(piece) : piece.slice(0, LIMIT),
							...(html ? { parse_mode: "HTML" } : {}),
							...(index === 0 && message.replyTo
								? { reply_parameters: { message_id: Number(message.replyTo), allow_sending_without_reply: true } }
								: {}),
						}),
					});
				let response = await sendPiece(true);
				// Markup Telegram cannot parse: the same words, plain.
				if (response.status === 400) response = await sendPiece(false);
				if (!response.ok)
					return {
						ok: false,
						error: `Telegram answered ${response.status}`,
						retryable: response.status >= 500 || response.status === 429,
					};
				first ??= String(((await response.json()) as { result?: { message_id?: number } }).result?.message_id ?? "");
			}
			for (const image of message.images ?? []) {
				const form = new FormData();
				form.set("chat_id", link.externalChat);
				form.set("caption", image.alt.slice(0, 1_000));
				form.set("photo", new Blob([image.png as BlobPart], { type: "image/png" }), image.name);
				const sent = await fetch(api("sendPhoto"), { method: "POST", body: form }).catch(() => undefined);
				if (sent?.ok) {
					first ??= String(((await sent.json()) as { result?: { message_id?: number } }).result?.message_id ?? "");
					continue;
				}
				// The picture did not go: its data goes as text instead.
				await notice(link.externalChat, image.fallback.slice(0, LIMIT)).catch(() => undefined);
			}
			return { ok: true, ...(first ? { messageId: first } : {}) };
		},
	};

	/** Tells a chat something outside a bot's thread (link confirmations, "send your code"). */
	const notice = async (chatId: string, text: string): Promise<void> => {
		await fetch(api("sendMessage"), {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ chat_id: chatId, text }),
		});
	};

	return {
		sender,
		notice,
		/** The messages a genuine webhook request carries; undefined when it is not genuine (trust boundary: the webhook). */
		async verify(request: Request): Promise<InboundMessage[] | undefined> {
			if (!(await safeEqual(request.headers.get("x-telegram-bot-api-secret-token") ?? "", config.webhookSecret)))
				return undefined;
			const update = (await request.json().catch(() => ({}))) as Update;
			const message = update.message;
			if (!message?.text || !message.from) return [];
			return [
				{
					channel: "telegram",
					externalChat: String(message.chat.id),
					externalUser: String(message.from.id),
					text: message.text,
					messageId: String(message.message_id),
					...(message.chat.type === "private"
						? {}
						: { mentioned: await addressed(message), ...(message.chat.title ? { title: message.chat.title } : {}) }),
				},
			];
		},
	};
}

export type Telegram = ReturnType<typeof telegram>;
