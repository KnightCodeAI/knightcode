// Mail addresses (spec section 10): an account has one address, its handle at the mail domain (MAIL_DOMAIN,
// node-runtime.md 7.1), and its bots share it. Each bot sends from it under its own name, and the account's address
// tagged with a bot ("raghav+ada@domain") always reaches that bot: replies to its mail go there.
import type { Sql } from "@knightcode/bots-ports";

/** The domain until the owner sets MAIL_DOMAIN. */
export const DEFAULT_MAIL_DOMAIN = "bots.knightcode.dev";

/** A bot's tag from its name: lowercase letters, digits and hyphens. */
export const botPart = (name: string) =>
	name
		.toLowerCase()
		.normalize("NFKD")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 30);

/** The account's one mail address: its handle at the mail domain. Its bots all send from it, each under its name. */
export const accountAddress = (handle: string, domain: string) => `${handle.toLowerCase()}@${domain}`;

/** The account's address tagged with a bot's name ("raghav+ada@domain"): mail to it always reaches that bot. */
export const taggedAddress = (handle: string, botName: string, domain: string) => {
	const tag = botPart(botName);
	return tag ? `${handle.toLowerCase()}+${tag}@${domain}` : undefined;
};

/** `Ada <raghav@domain>`: a bot's name, with what would break the header taken out, in front of the address. */
export const namedAddress = (name: string, address: string) => {
	const clean = name.replace(/[<>"\\\r\n,;]/g, "").trim();
	return clean ? `${clean} <${address}>` : address;
};

/** A bot's own address (the account's, tagged with it); undefined while the account has no handle. */
export async function botAddress(
	sql: Sql,
	domain: string,
	accountId: string,
	botId: string,
): Promise<string | undefined> {
	const handle = (await sql.query<{ handle: string }>("SELECT handle FROM handles WHERE account_id = $1", [accountId]))
		.rows[0]?.handle;
	const name = (await sql.query<{ name: string }>("SELECT name FROM bots WHERE id = $1", [botId])).rows[0]?.name;
	return handle && name ? taggedAddress(handle, name, domain) : undefined;
}

/**
 * Who mail to `address` is for (system scope: mail arrives before the account is known): the account whose handle it
 * is, and with a tag ("raghav+ada@"), that bot. Without `botId`, the mail is routed to the bot it is for.
 */
export async function mailOwner(sql: Sql, address: string): Promise<{ accountId: string; botId?: string } | undefined> {
	const [local] = address.trim().toLowerCase().split("@");
	const [handle, tag] = (local ?? "").split("+");
	if (!handle) return undefined;
	const { rows } = await sql.query<{ account_id: string }>("SELECT account_id FROM handles WHERE handle = $1", [
		handle,
	]);
	const accountId = rows[0]?.account_id;
	if (!accountId) return undefined;
	if (!tag) return { accountId };
	const bots = await sql.query<{ id: string; name: string }>(
		"SELECT id, name FROM bots WHERE account_id = $1 ORDER BY sort_order, created_at",
		[accountId],
	);
	const bot = bots.rows.find((row) => botPart(row.name) === tag);
	return bot ? { accountId, botId: bot.id } : { accountId };
}
