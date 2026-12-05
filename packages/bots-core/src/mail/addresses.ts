// Bot email addresses (spec section 10): `<bot>.<handle>@<mail domain>`. The bot part comes from the bot's name; a
// clash between one user's bots is the user's to resolve (no number suffixes, ever). A renamed bot keeps its old address
// delivering, and no address is ever reassigned. Reserved words and brand lookalikes are refused. Copied from the
// Worker's channels/addresses.ts; its edges changed from D1 to `Sql` (in the account's scope: an address another
// account holds conflicts on the key without being visible, so it reads as taken) and the domain from a constant to
// MAIL_DOMAIN (node-runtime.md 7.1).
import { checkName } from "@knightcode/bots-protocol";
import type { Sql } from "@knightcode/bots-ports";

/** The domain until the owner sets MAIL_DOMAIN. */
export const DEFAULT_MAIL_DOMAIN = "bots.knightcode.dev";

const RESERVED = new Set([
	"admin",
	"administrator",
	"root",
	"support",
	"help",
	"billing",
	"security",
	"postmaster",
	"hostmaster",
	"webmaster",
	"abuse",
	"noreply",
	"no-reply",
	"mailer-daemon",
	"bounce",
	"bounces",
	"info",
	"sales",
	"legal",
	"privacy",
	"team",
	"staff",
	"official",
	"system",
	"notifications",
	"verify",
	"account",
	"accounts",
	"payments",
	"dmarc",
]);
/** Brands a bot address must not pose as. */
const BRANDS = [
	"knightcode",
	"anthropic",
	"openai",
	"google",
	"gmail",
	"microsoft",
	"apple",
	"paypal",
	"stripe",
	"github",
	"slack",
	"telegram",
];

export class AddressRefused extends Error {
	constructor(reason: string) {
		super(reason);
		this.name = "AddressRefused";
	}
}

/** The bot part from a bot's name: lowercase letters, digits and hyphens. */
export const botPart = (name: string) =>
	name
		.toLowerCase()
		.normalize("NFKD")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 30);

/** `<bot>.<handle>@<domain>` for a bot's name and the user's handle. */
export const botAddress = (botName: string, handle: string, domain: string) =>
	`${botPart(botName)}.${handle.toLowerCase()}@${domain}`;

/** Why `local` (the part before @) is refused, or undefined when it may be used. */
export function refusal(local: string): string | undefined {
	const [bot, handle, extra] = local.split(".");
	if (!bot || !handle || extra !== undefined) return "An address is <bot>.<handle>.";
	if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(bot)) return "Use letters, digits and hyphens for the bot part.";
	if (RESERVED.has(bot) || RESERVED.has(handle)) return `"${RESERVED.has(bot) ? bot : handle}" is reserved.`;
	// Look-alike digits read as the letters they stand for (knightc0de), then separators go.
	const LOOKS: Record<string, string> = { "0": "o", "1": "l", "3": "e", "4": "a", "5": "s", "7": "t" };
	const squashed = bot.replace(/[013457]/g, (digit) => LOOKS[digit]!).replace(/[-0-9]/g, "");
	if (BRANDS.some((brand) => squashed.includes(brand))) return "That looks like another brand's name.";
	return undefined;
}

/**
 * Claims `address` for a bot. Refused when reserved, a lookalike, or taken by anyone (including the user's own other
 * bot, and any address ever used: addresses are never reassigned). The bot keeps its earlier addresses delivering.
 */
export async function claimBotAddress(
	sql: Sql,
	domain: string,
	input: { address: string; botId: string; accountId: string },
): Promise<string> {
	const address = input.address.trim().toLowerCase();
	const [local, at] = address.split("@");
	if (at !== domain || !local) throw new AddressRefused(`Addresses end in @${domain}.`);
	const reason = refusal(local);
	if (reason) throw new AddressRefused(reason);
	const inserted = await sql.query(
		"INSERT INTO bot_addresses (address, bot_id, account_id) VALUES ($1, $2, $3) ON CONFLICT (address) DO NOTHING RETURNING address",
		[address, input.botId, input.accountId],
	);
	if (inserted.rows.length !== 1) {
		const { rows } = await sql.query<{ bot_id: string }>("SELECT bot_id FROM bot_addresses WHERE address = $1", [
			address,
		]);
		// Claiming an address the bot already has is fine; anyone else's, or a retired one, is not.
		if (rows[0]?.bot_id !== input.botId)
			throw new AddressRefused("That address is taken. Pick another name for this bot's address.");
	}
	return address;
}

/**
 * The address from a bot's name, when the name makes a valid one and it is free; otherwise the bot keeps the address it
 * has (or the user picks one). Earlier addresses keep delivering.
 */
export async function claimNameAddress(
	sql: Sql,
	domain: string,
	handle: string | undefined,
	botId: string,
	accountId: string,
	name: string,
): Promise<void> {
	const local = name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "");
	if (!local || checkName(local) !== "ok" || !handle) return;
	try {
		await claimBotAddress(sql, domain, { address: `${local}.${handle}@${domain}`, botId, accountId });
	} catch (error) {
		if (!(error instanceof AddressRefused)) throw error;
	}
}

/** The bot's newest address, the one it sends from. */
export async function botEmail(sql: Sql, botId: string): Promise<string | undefined> {
	const { rows } = await sql.query<{ address: string }>(
		"SELECT address FROM bot_addresses WHERE bot_id = $1 ORDER BY seq DESC LIMIT 1",
		[botId],
	);
	return rows[0]?.address;
}

/** The bot and account an address delivers to (system scope: mail arrives before the account is known). */
export async function addressOwner(
	sql: Sql,
	address: string,
): Promise<{ botId: string; accountId: string } | undefined> {
	const { rows } = await sql.query<{ bot_id: string; account_id: string }>(
		"SELECT bot_id, account_id FROM bot_addresses WHERE address = $1",
		[address.trim().toLowerCase()],
	);
	return rows[0] && { botId: rows[0].bot_id, accountId: rows[0].account_id };
}

/** The account's one mail address: its handle at the mail domain. Its bots all send from it, each under its name. */
export const accountAddress = (handle: string, domain: string) => `${handle.toLowerCase()}@${domain}`;

/** `Ada <raghav@domain>`: a bot's name, with what would break the header taken out, in front of the address. */
export const namedAddress = (name: string, address: string) => {
	const clean = name.replace(/[<>"\\\r\n,;]/g, "").trim();
	return clean ? `${clean} <${address}>` : address;
};

/**
 * Who mail to `address` is for (system scope: mail arrives before the account is known): a bot's own address, the
 * account's address (its handle), or the account's address tagged with a bot ("raghav+ada@"), which goes to that bot.
 * Without `botId`, the mail is routed to the bot it is for.
 */
export async function mailOwner(sql: Sql, address: string): Promise<{ accountId: string; botId?: string } | undefined> {
	const own = await addressOwner(sql, address);
	if (own) return own;
	const [local] = address.trim().toLowerCase().split("@");
	const [handle, tag] = (local ?? "").split("+");
	if (!handle || handle.includes(".")) return undefined;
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
