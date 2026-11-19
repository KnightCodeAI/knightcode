// Telegram (spec section 10): one KnightCode Bots Telegram bot for everyone. Its webhook carries the secret token set
// when the webhook was registered; a chat is linked to a user's bot with a code from Settings, then its messages reach
// that bot's thread and the bot's replies go back to it.
import type { Env } from "../env.ts";
import type { ChannelAdapter, ChannelDelivery, ChannelLink, ChannelOutbound, InboundMessage } from "./contract.ts";
import { splitMarkdown, toTelegramHtml } from "./format.ts";
import { safeEqual } from "../auth/util.ts";

const LIMIT = 4_096;

type Message = {
	message_id: number;
	chat: { id: number; type: string; title?: string };
	from?: { id: number };
	text?: string;
	entities?: { type: string; offset: number; length: number }[];
	reply_to_message?: { from?: { id: number } };
};
type Update = { message?: Message };

const api = (env: Env, method: string) => `${env.TELEGRAM_API_URL ?? "https://api.telegram.org"}/bot${env.TELEGRAM_BOT_TOKEN}/${method}`;

/** Markdown per message: HTML tags and escapes make the sent text longer than the Markdown. */
const MARKDOWN_LIMIT = 3_500;

let username: Promise<string | undefined> | undefined;

/** A group message meant for the bot: it names the bot (`@bot`, `/command@bot`) or replies to one of its messages. */
async function addressed(env: Env, message: Message): Promise<boolean> {
	if (message.reply_to_message?.from && String(message.reply_to_message.from.id) === env.TELEGRAM_BOT_TOKEN?.split(":")[0]) return true;
	const name = await (username ??= fetch(api(env, "getMe"))
		.then(async (response) => ((await response.json()) as { result?: { username?: string } }).result?.username?.toLowerCase())
		.catch(() => undefined));
	if (!name) username = undefined;
	return (message.entities ?? []).some(
		(entity) =>
			(entity.type === "mention" || entity.type === "bot_command") &&
			message.text!.slice(entity.offset, entity.offset + entity.length).toLowerCase().endsWith(`@${name}`),
	);
}

export const telegramChannel: ChannelAdapter = {
	id: "telegram",
	async verify(request, env) {
		if (!env.TELEGRAM_WEBHOOK_SECRET || !(await safeEqual(request.headers.get("x-telegram-bot-api-secret-token") ?? "", env.TELEGRAM_WEBHOOK_SECRET))) return undefined;
		const update = (await request.json().catch(() => ({}))) as Update;
		const message = update.message;
		if (!message?.text || !message.from) return [];
		const inbound: InboundMessage = {
			channel: "telegram",
			externalChat: String(message.chat.id),
			externalUser: String(message.from.id),
			text: message.text,
			messageId: String(message.message_id),
			...(message.chat.type === "private" ? {} : { mentioned: await addressed(env, message), ...(message.chat.title ? { title: message.chat.title } : {}) }),
		};
		return [inbound];
	},
	async send(env: Env, link: ChannelLink, message: ChannelOutbound): Promise<ChannelDelivery> {
		if (!env.TELEGRAM_BOT_TOKEN) return { ok: false, error: "Telegram is not set up", retryable: false };
		let first: string | undefined;
		// A reply that is only a picture has no text to send first.
		// In order, one message at a time; each piece is whole Markdown, so its formatting and links survive the split.
		for (const [index, piece] of (message.text.trim() ? splitMarkdown(message.text, MARKDOWN_LIMIT) : []).entries()) {
			const sendPiece = (html: boolean) =>
				fetch(api(env, "sendMessage"), {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						chat_id: link.externalChat,
						text: html ? toTelegramHtml(piece) : piece.slice(0, LIMIT),
						...(html ? { parse_mode: "HTML" } : {}),
						...(index === 0 && message.replyTo ? { reply_parameters: { message_id: Number(message.replyTo), allow_sending_without_reply: true } } : {}),
					}),
				});
			let response = await sendPiece(true);
			// Markup Telegram cannot parse: the same words, plain.
			if (response.status === 400) response = await sendPiece(false);
			if (!response.ok) return { ok: false, error: `Telegram answered ${response.status}`, retryable: response.status >= 500 || response.status === 429 };
			first ??= String(((await response.json()) as { result?: { message_id?: number } }).result?.message_id ?? "");
		}
		for (const image of message.images ?? []) {
			const form = new FormData();
			form.set("chat_id", link.externalChat);
			form.set("caption", image.alt.slice(0, 1_000));
			form.set("photo", new Blob([image.png], { type: "image/png" }), image.name);
			const sent = await fetch(api(env, "sendPhoto"), { method: "POST", body: form }).catch(() => undefined);
			if (sent?.ok) {
				first ??= String(((await sent.json()) as { result?: { message_id?: number } }).result?.message_id ?? "");
				continue;
			}
			// The picture did not go: its data goes as text instead.
			await fetch(api(env, "sendMessage"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: link.externalChat, text: image.fallback.slice(0, LIMIT) }) }).catch(() => undefined);
		}
		return { ok: true, ...(first ? { messageId: first } : {}) };
	},
};

/** Tells a chat something outside a bot's thread (link confirmations, "send your code"). */
export async function telegramNotice(env: Env, chatId: string, text: string): Promise<void> {
	if (!env.TELEGRAM_BOT_TOKEN) return;
	await fetch(api(env, "sendMessage"), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ chat_id: chatId, text }),
	});
}
