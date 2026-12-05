// Linking a chat to an account (spec section 10): the user gets a code in Settings and sends it to the KnightCode Bots
// Telegram bot (or mentions the Slack app with it) within ten minutes. Codes are single-use and stored hashed. Slack
// DMs are linked from Settings ("Link DMs"). A link makes the chat the account's: each message goes to the bot it is
// for (router.ts), unless the owner pinned the chat to one bot. Issuing runs in the account's scope; consuming and
// routing run in the system scope, since a webhook does not know the account until the row says.
import type { Sql } from "@knightcode/bots-ports";
import { sha256 } from "../auth/util.ts";
import type { ChannelId, StoredLink } from "./contract.ts";

const CODE_TTL_MS = 10 * 60_000;
/** No 0/O or 1/I: the code is read off a screen and typed. */
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export async function issueLinkCode(
	sql: Sql,
	/** With `botId`, the chat the code links is pinned to that bot. */
	input: { channel: ChannelId; accountId: string; botId?: string },
	now = Date.now(),
): Promise<{ code: string; expiresAt: number }> {
	const bytes = crypto.getRandomValues(new Uint8Array(8));
	const code = [...bytes].map((b) => ALPHABET[b % ALPHABET.length]).join("");
	const expiresAt = now + CODE_TTL_MS;
	await sql.query(
		"INSERT INTO link_codes (code_hash, channel, account_id, bot_id, expires_at) VALUES ($1, $2, $3, $4, $5)",
		[await sha256(code), input.channel, input.accountId, input.botId ?? null, expiresAt],
	);
	return { code, expiresAt };
}

/** Links `externalChat` with a code sent from it: once, within ten minutes. Undefined for anything else. */
export async function consumeLinkCode(
	sql: Sql,
	input: { channel: ChannelId; code: string; externalChat: string; group?: boolean },
	now = Date.now(),
): Promise<StoredLink | undefined> {
	const code = input.code.trim().toUpperCase();
	if (!/^[A-Z2-9]{8}$/.test(code)) return undefined;
	const { rows } = await sql.query<{ account_id: string; bot_id: string | null }>(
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
		...(row.bot_id ? { botId: row.bot_id } : {}),
		mode,
	});
}

/** Links a chat to an account (pinned to a bot when `link.botId` is set); linking it again starts it afresh. */
export async function setLink(sql: Sql, link: StoredLink, now = Date.now()): Promise<StoredLink> {
	await sql.query(
		"INSERT INTO channel_links (channel, external_chat, account_id, bot_id, mode, created_at) VALUES ($1, $2, $3, $4, $5, $6) " +
			"ON CONFLICT (channel, external_chat) DO UPDATE SET account_id = excluded.account_id, bot_id = excluded.bot_id, mode = excluded.mode, last_bot_id = NULL, last_routed_at = NULL",
		[link.channel, link.externalChat, link.accountId, link.botId ?? null, link.mode, now],
	);
	return {
		channel: link.channel,
		externalChat: link.externalChat,
		accountId: link.accountId,
		mode: link.mode,
		...(link.botId ? { botId: link.botId } : {}),
	};
}

export async function linkFor(sql: Sql, channel: ChannelId, externalChat: string): Promise<StoredLink | undefined> {
	const { rows } = await sql.query<{
		account_id: string;
		bot_id: string | null;
		mode: StoredLink["mode"];
		last_bot_id: string | null;
		last_routed_at: string | null;
	}>(
		"SELECT account_id, bot_id, mode, last_bot_id, last_routed_at FROM channel_links WHERE channel = $1 AND external_chat = $2",
		[channel, externalChat],
	);
	const row = rows[0];
	return row
		? {
				channel,
				externalChat,
				accountId: row.account_id,
				mode: row.mode,
				...(row.bot_id ? { botId: row.bot_id } : {}),
				...(row.last_bot_id ? { lastBotId: row.last_bot_id } : {}),
				...(row.last_routed_at ? { lastRoutedAt: Number(row.last_routed_at) } : {}),
			}
		: undefined;
}

/** A routed chat was just talking to `botId`. */
export async function noteRouted(
	sql: Sql,
	channel: ChannelId,
	externalChat: string,
	botId: string,
	now = Date.now(),
): Promise<void> {
	await sql.query(
		"UPDATE channel_links SET last_bot_id = $1, last_routed_at = $2 WHERE channel = $3 AND external_chat = $4",
		[botId, now, channel, externalChat],
	);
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
