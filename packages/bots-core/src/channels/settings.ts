// Chat apps in Settings (spec section 10): the account's linked chats (each shared by all its bots, or pinned to one),
// their modes and room rules, the codes that link a Telegram chat or a Slack channel, the owner's Slack DMs, the
// account's mail address and the bots' older addresses. Copied from the
// Worker's UserObject (channels, telegramCode, slackChannelCode, linkSlackDms, updateChannelLink, setChannelTitle,
// channelRules, deleteChannelLink); its edges changed from D1 and the object's documents to `Sql` in the account's
// scope. A linked group's name and rules stay in the account's "channel-links" document.
import type { Channels, ChannelLink as ProtocolChannelLink } from "@knightcode/bots-protocol";
import type { Sql } from "@knightcode/bots-ports";
import { markOnboarding } from "../account/account.ts";
import { readDoc, updateDoc } from "../account/docs.ts";
import { BotError } from "../bots/bots.ts";
import type { ChannelId } from "./contract.ts";
import { accountAddress } from "../mail/addresses.ts";
import { issueLinkCode } from "./linking.ts";

type Extras = Record<string, { rules?: string; title?: string }>;
const EXTRAS = "channel-links";
const noExtras = (): Extras => ({});

/** The account's chat apps: links, whether Slack is installed, its mail address and the bots' older addresses. */
export async function channels(sql: Sql, accountId: string, mailDomain?: string): Promise<Channels> {
	const links = await sql.query<{
		// Work sent through the API is never a linked chat.
		channel: Exclude<ChannelId, "api">;
		external_chat: string;
		bot_id: string | null;
		mode: string;
		created_at: string;
	}>(
		"SELECT channel, external_chat, bot_id, mode, created_at FROM channel_links WHERE account_id = $1 ORDER BY created_at",
		[accountId],
	);
	const slack = await sql.query("SELECT 1 FROM slack_teams WHERE account_id = $1 LIMIT 1", [accountId]);
	const addresses = await sql.query<{ bot_id: string; address: string; name: string | null }>(
		"SELECT a.bot_id, a.address, b.name FROM bot_addresses a LEFT JOIN bots b ON b.id = a.bot_id WHERE a.account_id = $1 ORDER BY a.seq",
		[accountId],
	);
	const extras = await readDoc(sql, accountId, EXTRAS, noExtras);
	const handle = (await sql.query<{ handle: string }>("SELECT handle FROM handles WHERE account_id = $1", [accountId]))
		.rows[0]?.handle;
	// A chat by what the owner knows it as: their direct messages, or a group or channel by its name.
	const label = (row: { channel: string; external_chat: string; mode: string }) => {
		if (row.channel === "email") return row.external_chat;
		if (row.mode === "direct") return "Direct messages";
		const title = extras[`${row.channel}:${row.external_chat}`]?.title;
		if (row.channel === "slack") return title ? `#${title}` : `Channel ${row.external_chat.split(":")[1]}`;
		return title ?? `Group ${row.external_chat}`;
	};
	return {
		links: links.rows.map((row) => {
			const id = `${row.channel}:${row.external_chat}`;
			return {
				id,
				channel: row.channel,
				...(row.bot_id ? { botId: row.bot_id } : {}),
				externalId: row.external_chat,
				label: label(row),
				...(row.mode === "mentions" || row.mode === "listen" ? { mode: row.mode } : {}),
				...(extras[id]?.rules ? { rules: extras[id].rules } : {}),
				createdAt: Number(row.created_at),
			};
		}),
		slackInstalled: slack.rows.length > 0,
		...(handle && mailDomain ? { address: accountAddress(handle, mailDomain) } : {}),
		addresses: addresses.rows.map((row) => ({
			botId: row.bot_id,
			address: row.address,
			...(row.name ? { name: row.name } : {}),
		})),
	};
}

/**
 * A code to link a chat (sent to the Telegram bot, or mentioning the Slack app in a channel, or to another chat app):
 * the chat becomes the account's, shared by its bots, or pinned to `botId` when given.
 */
export const linkCode = (sql: Sql, accountId: string, channel: Exclude<ChannelId, "email" | "api">, botId?: string) =>
	issueLinkCode(sql, { channel, accountId, ...(botId ? { botId } : {}) });

/** Links the owner's own Slack DMs with the app (those of the Slack user who installed it): shared, or pinned to `botId`. */
export async function linkSlackDms(
	sql: Sql,
	accountId: string,
	botId?: string,
	now = Date.now(),
): Promise<ProtocolChannelLink> {
	const { rows } = await sql.query<{ team_id: string; owner_user_id: string | null }>(
		"SELECT team_id, owner_user_id FROM slack_teams WHERE account_id = $1 LIMIT 1",
		[accountId],
	);
	const team = rows[0];
	if (!team) throw new BotError(400, "slack_not_installed", "Slack is not installed for this account");
	// The DMs of the Slack user who installed the app (inbound DMs are keyed "<team>:<user>"); nobody else's.
	if (!team.owner_user_id)
		throw new BotError(400, "slack_reinstall", "Reinstall the Slack app to link your direct messages");
	const externalChat = `${team.team_id}:${team.owner_user_id}`;
	await sql.query(
		"INSERT INTO channel_links (channel, external_chat, account_id, bot_id, mode, created_at) VALUES ('slack', $1, $2, $3, 'direct', $4) " +
			"ON CONFLICT (channel, external_chat) DO UPDATE SET account_id = excluded.account_id, bot_id = excluded.bot_id, mode = 'direct', created_at = excluded.created_at, last_bot_id = NULL, last_routed_at = NULL",
		[externalChat, accountId, botId ?? null, now],
	);
	await markOnboarding(sql, accountId, "chat-app");
	return {
		id: `slack:${externalChat}`,
		channel: "slack",
		...(botId ? { botId } : {}),
		externalId: externalChat,
		label: "Slack direct messages",
		createdAt: now,
	};
}

/**
 * Pins a link to a bot (`botId`) or shares it with every bot again (`botId: null`), changes a room's mode, or sets its
 * rules; the link as it is now.
 */
export async function updateChannelLink(
	sql: Sql,
	accountId: string,
	id: string,
	patch: { botId?: string | null; mode?: "mentions" | "listen"; rules?: string },
): Promise<ProtocolChannelLink | undefined> {
	const [channel, ...rest] = id.split(":");
	const externalChat = rest.join(":");
	if (patch.botId !== undefined)
		await sql.query(
			"UPDATE channel_links SET bot_id = $1, last_bot_id = NULL, last_routed_at = NULL WHERE channel = $2 AND external_chat = $3 AND account_id = $4",
			[patch.botId, channel, externalChat, accountId],
		);
	if (patch.mode)
		await sql.query(
			"UPDATE channel_links SET mode = $1 WHERE channel = $2 AND external_chat = $3 AND account_id = $4",
			[patch.mode, channel, externalChat, accountId],
		);
	if (patch.rules !== undefined)
		await updateDoc(sql, accountId, EXTRAS, noExtras, (extras) => {
			extras[id] = { ...extras[id], rules: patch.rules };
		});
	return (await channels(sql, accountId)).links.find((link) => link.id === id);
}

/** A linked group's name, as its chat app gave it. */
export async function setChannelTitle(sql: Sql, accountId: string, id: string, title: string): Promise<void> {
	await updateDoc(sql, accountId, EXTRAS, noExtras, (extras) => {
		extras[id] = { ...extras[id], title: title.slice(0, 200) };
	});
}

/** The owner's rules for a room the bot is in. */
export async function channelRules(sql: Sql, accountId: string, id: string): Promise<string | undefined> {
	return (await readDoc(sql, accountId, EXTRAS, noExtras))[id]?.rules;
}

export async function deleteChannelLink(sql: Sql, accountId: string, id: string): Promise<void> {
	const [channel, ...rest] = id.split(":");
	await sql.query("DELETE FROM channel_links WHERE channel = $1 AND external_chat = $2 AND account_id = $3", [
		channel,
		rest.join(":"),
		accountId,
	]);
}
