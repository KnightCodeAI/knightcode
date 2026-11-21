// Linking a chat to a bot (spec section 10): the user picks a bot in Settings and sends the shown code to the
// KnightCode Bots Telegram bot (or mentions the Slack app with it) within ten minutes. Codes are single-use and stored
// hashed. Slack DMs are linked from Settings ("Link DMs"); a link routes that chat to one bot of one account. Copied
// from the Worker's channels/linking.ts; its edge changed from D1 to `Sql`. Issuing runs in the account's scope;
// consuming and routing run in the system scope, since a webhook does not know the account until the row says.
import type { Sql } from "@knightcode/bots-ports";
import { sha256 } from "../auth/util.ts";
import type { ChannelId, ChannelLink } from "./contract.ts";

const CODE_TTL_MS = 10 * 60_000;
/** No 0/O or 1/I: the code is read off a screen and typed. */
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export async function issueLinkCode(
	sql: Sql,
	input: { channel: ChannelId; accountId: string; botId: string },
	now = Date.now(),
): Promise<{ code: string; expiresAt: number }> {
	const bytes = crypto.getRandomValues(new Uint8Array(8));
	const code = [...bytes].map((b) => ALPHABET[b % ALPHABET.length]).join("");
	const expiresAt = now + CODE_TTL_MS;
	await sql.query(
		"INSERT INTO link_codes (code_hash, channel, account_id, bot_id, expires_at) VALUES ($1, $2, $3, $4, $5)",
		[await sha256(code), input.channel, input.accountId, input.botId, expiresAt],
	);
	return { code, expiresAt };
}

/** Links `externalChat` with a code sent from it: once, within ten minutes. Undefined for anything else. */
export async function consumeLinkCode(
	sql: Sql,
	input: { channel: ChannelId; code: string; externalChat: string; group?: boolean },
	now = Date.now(),
): Promise<ChannelLink | undefined> {
	const code = input.code.trim().toUpperCase();
	if (!/^[A-Z2-9]{8}$/.test(code)) return undefined;
	const { rows } = await sql.query<{ account_id: string; bot_id: string }>(
		"DELETE FROM link_codes WHERE code_hash = $1 AND channel = $2 AND expires_at > $3 RETURNING account_id, bot_id",
		[await sha256(code), input.channel, now],
	);
	const row = rows[0];
	if (!row) return undefined;
	// A group (a Telegram group's negative id, a Slack channel) starts with the bot answering only when it is named.
	const mode = (input.group ?? input.externalChat.startsWith("-")) ? "mentions" : "direct";
	return setLink(sql, {
		channel: input.channel,
		externalChat: input.externalChat,
		accountId: row.account_id,
		botId: row.bot_id,
		mode,
	});
}

export async function setLink(sql: Sql, link: ChannelLink, now = Date.now()): Promise<ChannelLink> {
	await sql.query(
		"INSERT INTO channel_links (channel, external_chat, account_id, bot_id, mode, created_at) VALUES ($1, $2, $3, $4, $5, $6) " +
			"ON CONFLICT (channel, external_chat) DO UPDATE SET account_id = excluded.account_id, bot_id = excluded.bot_id, mode = excluded.mode",
		[link.channel, link.externalChat, link.accountId, link.botId, link.mode, now],
	);
	return link;
}

export async function linkFor(sql: Sql, channel: ChannelId, externalChat: string): Promise<ChannelLink | undefined> {
	const { rows } = await sql.query<{ account_id: string; bot_id: string; mode: ChannelLink["mode"] }>(
		"SELECT account_id, bot_id, mode FROM channel_links WHERE channel = $1 AND external_chat = $2",
		[channel, externalChat],
	);
	const row = rows[0];
	return row ? { channel, externalChat, accountId: row.account_id, botId: row.bot_id, mode: row.mode } : undefined;
}

/** The Slack user who installed the app in `team` for the account; undefined when the account did not install it. */
export async function slackInstaller(
	sql: Sql,
	team: string,
	accountId: string,
): Promise<{ ownerUserId?: string } | undefined> {
	const { rows } = await sql.query<{ owner_user_id: string | null }>(
		"SELECT owner_user_id FROM slack_teams WHERE team_id = $1 AND account_id = $2",
		[team, accountId],
	);
	const row = rows[0];
	return row ? (row.owner_user_id ? { ownerUserId: row.owner_user_id } : {}) : undefined;
}
