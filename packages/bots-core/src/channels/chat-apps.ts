// More chat apps (Discord, WhatsApp, Microsoft Teams, Google Chat, iMessage), all linked the way Telegram is: the owner
// gets a code in Settings, Chat apps, and sends it from the chat they want linked; the chat is then the account's, and
// each message goes to the bot it is for (or the bot the owner pinned the chat to). A direct chat carries the owner's words; in a group, words from anyone but the owner are outside text, and the bot answers only
// when named unless the owner chose Listen. iMessage runs through the owner's own Mac, so its codes and chats belong to
// that account alone. Where an app needs more than a chat's id to answer it (a Discord DM channel, a Teams service
// address, a Google Chat space), the address heard last is kept in `chat_addresses`.
import type { Database, Sql } from "@knightcode/bots-ports";
import { markOnboarding } from "../account/account.ts";
import { sha256 } from "../auth/util.ts";
import type { ChannelId, InboundMessage } from "./contract.ts";
import { consumeLinkCode, linkFor } from "./linking.ts";
import { setChannelTitle } from "./settings.ts";
import { type ChannelRouting, linkedText, namedInRoom } from "./inbound.ts";
import { routeChat } from "./router.ts";

/** The chat apps linked by a code, by id, as Settings names them. */
export const CHAT_APPS = {
	discord: "Discord",
	whatsapp: "WhatsApp",
	teams: "Microsoft Teams",
	googlechat: "Google Chat",
	imessage: "iMessage",
} as const;
export type ChatAppId = keyof typeof CHAT_APPS;

export const isChatApp = (channel: string): channel is ChatAppId => channel in CHAT_APPS;

/** Where to send the code from, per app, for Settings and the "send your code" answer. */
export const CHAT_APP_HOW: Record<ChatAppId, string> = {
	discord:
		"Send it in a direct message to the KnightCode Bots app on Discord, or mention the app with it in a server channel.",
	whatsapp: "Send it on WhatsApp to the KnightCode Bots number.",
	teams:
		"Send it to the KnightCode Bots app in Microsoft Teams, or mention the app with it in a team channel or group chat.",
	googlechat: "Send it to the KnightCode Bots app in Google Chat, or mention the app with it in a space.",
	imessage: "Send it by iMessage to the Apple ID your Mac's BlueBubbles server is signed in with.",
};

/** What a chat app's messages need: the routing, and a way to answer a chat outside any bot's thread. */
export type ChatAppRouting = Pick<ChannelRouting, "database" | "toBot" | "judge"> & {
	notice(channel: ChatAppId, externalChat: string, text: string): Promise<void>;
};

/** A chat app message's extra facts: whether it came from a group, and the key of its sender's direct chat. */
export interface ChatAppMessage extends InboundMessage {
	channel: ChatAppId;
	group: boolean;
	/**
	 * The key a direct chat with the sender has (Discord `dm:<user>`, a WhatsApp number): a group message whose sender's
	 * own direct chat is linked to the same account is the owner's own words.
	 */
	directChat: string;
	/** Where replies to this chat go, kept for the sender. */
	address?: Record<string, unknown>;
}

/**
 * One delivery's messages: a link code links the chat; a linked chat's message goes to its bot. With `accountId`
 * (an app the owner runs on their own computer, iMessage), only that account's codes and chats count.
 */
export async function chatAppMessages(
	routing: ChatAppRouting,
	messages: ChatAppMessage[],
	accountId?: string,
): Promise<void> {
	const { database } = routing;
	for (const message of messages) {
		if (message.address) await saveChatAddress(database, message.channel, message.externalChat, message.address);
		// A code is tried first, so a chat already linked can move to another bot. Mentions of the app are not the code.
		const code = message.text.replace(/<@!?\d+>|@\S+/g, "").trim();
		const linked = await database.system("chat app: link code", async (sql) => {
			if (accountId && !(await codeOfAccount(sql, code, accountId))) return undefined;
			return consumeLinkCode(sql, {
				channel: message.channel,
				code,
				externalChat: message.externalChat,
				group: message.group,
			});
		});
		const found = linked
			? undefined
			: await database.system("chat app: route", (sql) => linkFor(sql, message.channel, message.externalChat));
		const stored = found && (!accountId || found.accountId === accountId) ? found : undefined;
		if (stored) {
			// "Mentions only": the rest of a group's talk is not for the bots.
			if (message.group && !(await namedInRoom(database, stored, message))) continue;
			const link = await routeChat(database, routing.judge, stored, message.text);
			if (!link) {
				await routing
					.notice(message.channel, message.externalChat, "Make a bot in KnightCode Bots first.")
					.catch((error: unknown) => console.error(`${message.channel}: notice`, error));
				continue;
			}
			const outside =
				message.group &&
				(await database.system("chat app: sender", (sql) => linkFor(sql, message.channel, message.directChat)))
					?.accountId !== link.accountId;
			await routing.toBot(link, message, { outside });
			continue;
		}
		// An unlinked group's talk is not for the bot: only being named there gets the "send your code" answer.
		if (!linked && message.group && message.mentioned === false) continue;
		if (linked)
			await database.account(linked.accountId, async (sql) => {
				await markOnboarding(sql, linked.accountId, "chat-app");
				if (message.title)
					await setChannelTitle(sql, linked.accountId, `${message.channel}:${message.externalChat}`, message.title);
			});
		await routing
			.notice(
				message.channel,
				message.externalChat,
				!linked
					? `Send the link code shown in KnightCode Bots, Settings, Chat apps.`
					: linked.botId && linked.mode === "mentions"
						? "Linked. Mention me here to reach your bot. To have it follow the whole conversation, choose Listen in KnightCode Bots, Settings, Chat apps."
						: linkedText(linked),
			)
			.catch((error: unknown) => console.error(`${message.channel}: notice`, error));
	}
}

/** Whether `code` is a live link code of `accountId`; codes are stored hashed. */
async function codeOfAccount(sql: Sql, code: string, accountId: string): Promise<boolean> {
	const { rows } = await sql.query("SELECT 1 FROM link_codes WHERE code_hash = $1 AND account_id = $2", [
		await sha256(code.trim().toUpperCase()),
		accountId,
	]);
	return rows.length > 0;
}

/** Keeps where replies to a chat go. */
export async function saveChatAddress(
	database: Database,
	channel: ChannelId,
	externalChat: string,
	address: Record<string, unknown>,
): Promise<void> {
	await database.system("chat app: address", (sql) =>
		sql.query(
			"INSERT INTO chat_addresses (channel, external_chat, address, updated_at) VALUES ($1, $2, $3, $4) ON CONFLICT (channel, external_chat) DO UPDATE SET address = excluded.address, updated_at = excluded.updated_at",
			[channel, externalChat, JSON.stringify(address), Date.now()],
		),
	);
}

/** Where replies to a chat go, as last heard. */
export async function chatAddress<T extends Record<string, unknown>>(
	database: Database,
	channel: ChannelId,
	externalChat: string,
): Promise<T | undefined> {
	const { rows } = await database.system("chat app: address read", (sql) =>
		sql.query<{ address: T }>("SELECT address FROM chat_addresses WHERE channel = $1 AND external_chat = $2", [
			channel,
			externalChat,
		]),
	);
	return rows[0]?.address;
}

/** Markdown as plain text, for apps that show no formatting (iMessage): marks dropped, links as "text (url)". */
export function toPlainText(markdown: string): string {
	return markdown
		.replace(/```[a-z]*\n?([\s\S]*?)```/g, "$1")
		.replace(/`([^`]+)`/g, "$1")
		.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, "$1 ($2)")
		.replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)")
		.replace(/\*\*([^*]+)\*\*/g, "$1")
		.replace(/__([^_]+)__/g, "$1")
		.replace(/(^|\W)\*([^*\n]+)\*(?=\W|$)/g, "$1$2")
		.replace(/(^|\W)_([^_\n]+)_(?=\W|$)/g, "$1$2")
		.replace(/~~([^~]+)~~/g, "$1")
		.replace(/^#{1,6}\s+/gm, "")
		.replace(/^\s*[-*]\s+/gm, "• ");
}
