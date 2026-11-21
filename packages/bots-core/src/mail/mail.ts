// Email (spec section 10): each bot sends from its own address. Replies keep Message-ID, In-Reply-To and References so
// threads stay together. The domain's reputation is shared, so mail to people who have not written to the user's bots
// first is capped at 50 recipients a day per user, and a bounce or complaint rate above the threshold pauses that
// user's outbound mail. Replies to correspondents are not capped. Copied from the Worker's channels/email.ts; its edges
// changed from D1 to `Sql` and from the send_email binding to the mail port. One change of substance: the object and
// D1 ran one send's check and record without another send between them; here the account's `mail_health` row is
// locked for the transaction that checks and records, so two processes cannot both take the 50th place.
import type { Database, MailSender, Sql } from "@knightcode/bots-ports";
import { botEmail } from "./addresses.ts";
import { hmacHex, sameSignature } from "../channels/slack-events.ts";
import type {
	ChannelDelivery,
	ChannelLink,
	ChannelOutbound,
	ChannelSender,
	OutboundImage,
} from "../channels/contract.ts";

/** What sending mail needs: the account's tables, the provider (undefined when not set up), and the domain. */
export interface MailConfig {
	database: Database;
	sender: MailSender | undefined;
	domain: string;
}

/** Splits a MIME entity into its headers (lower-case names, folded lines joined) and its body. */
function entity(raw: string): { headers: Map<string, string>; body: string } {
	const cut = /\r?\n\r?\n/.exec(raw);
	const head = cut ? raw.slice(0, cut.index) : raw;
	const headers = new Map<string, string>();
	for (const line of head.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
		const colon = line.indexOf(":");
		if (colon > 0) headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
	}
	return { headers, body: cut ? raw.slice(cut.index + cut[0].length) : "" };
}

/** A part's body with its transfer encoding undone, read in its charset. */
function decodeBody(headers: Map<string, string>, body: string): string {
	const encoding = (headers.get("content-transfer-encoding") ?? "").toLowerCase();
	const charset = /charset="?([^";\s]+)/i.exec(headers.get("content-type") ?? "")?.[1] ?? "utf-8";
	let bytes: Uint8Array | undefined;
	if (encoding === "base64") bytes = Uint8Array.from(atob(body.replace(/\s+/g, "")), (c) => c.charCodeAt(0));
	else if (encoding === "quoted-printable") {
		const flat = body.replace(/=\r?\n/g, "");
		const out: number[] = [];
		for (let i = 0; i < flat.length; i++) {
			const hex = flat[i] === "=" ? /^[0-9A-Fa-f]{2}$/.exec(flat.slice(i + 1, i + 3)) : null;
			if (hex) {
				out.push(parseInt(hex[0], 16));
				i += 2;
			} else out.push(flat.charCodeAt(i) & 0xff);
		}
		bytes = Uint8Array.from(out);
	}
	if (!bytes) return body;
	try {
		return new TextDecoder(charset).decode(bytes);
	} catch {
		return new TextDecoder().decode(bytes);
	}
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const decodeEntities = (text: string) =>
	text.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (whole, code: string) =>
		code[0] === "#"
			? String.fromCodePoint(
					code[1]?.toLowerCase() === "x" ? Number.parseInt(code.slice(2), 16) : Number(code.slice(1)),
				)
			: (ENTITIES[code.toLowerCase()] ?? whole),
	);

/** Readable text from HTML: no scripts, styles or tags, block breaks kept as newlines (the Worker's tools/web-fetch.ts). */
export function htmlToText(html: string): string {
	return decodeEntities(
		html
			.replace(/<!--[\s\S]*?(?:-->|$)/g, "")
			.replace(/<(script|style|noscript|svg|head)\b[\s\S]*?<\/\1>/gi, "")
			.replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)\b[^>]*>/gi, "\n")
			.replace(/<[^>]+>/g, ""),
	)
		.replace(/[ \t]+/g, " ")
		.replace(/\n\s*\n\s*/g, "\n\n")
		.trim();
}

/**
 * What a mail says, as text for the bot: no headers, the plain part of a multipart mail (else its HTML as text), and
 * transfer encodings undone. Attachments are left out.
 */
export function mailText(raw: string): string {
	const find = (part: string, depth = 0): { type: "plain" | "html"; text: string } | undefined => {
		const { headers, body } = entity(part);
		const type = (headers.get("content-type") ?? "text/plain").toLowerCase();
		const boundary = /boundary="?([^";]+)"?/i.exec(headers.get("content-type") ?? "")?.[1];
		if (type.startsWith("multipart/") && boundary && depth < 5) {
			const parts = body
				.split(`--${boundary}`)
				.slice(1)
				.filter((piece) => !piece.startsWith("--"));
			const found = parts
				.map((piece) => find(piece.replace(/^\r?\n/, ""), depth + 1))
				.filter((hit) => hit !== undefined);
			return found.find((hit) => hit.type === "plain") ?? found[0];
		}
		if (/^attachment/i.test(headers.get("content-disposition") ?? "")) return undefined;
		if (type.startsWith("text/html")) return { type: "html", text: htmlToText(decodeBody(headers, body)) };
		if (type.startsWith("text/")) return { type: "plain", text: decodeBody(headers, body) };
		return undefined;
	};
	return (find(raw)?.text ?? "").trim();
}

/** The headers of a raw mail (lower-case names), for an inbound mail's subject, Message-ID and References. */
export const mailHeaders = (raw: string): Map<string, string> => entity(raw).headers;

export const NEW_RECIPIENTS_PER_DAY = 50;
/** Bounces and complaints above this share of mail sent (after enough mail to judge) pause sending for a day. */
export const BOUNCE_RATE = 0.05;
const BOUNCE_MIN_SENT = 20;
const PAUSE_MS = 24 * 60 * 60_000;

const day = (now: number) => new Date(now).toISOString().slice(0, 10);

/** Someone wrote to one of the account's bots: replies to them are never capped. Runs in the account's scope. */
export async function recordCorrespondent(sql: Sql, accountId: string, address: string): Promise<void> {
	await sql.query("INSERT INTO mail_correspondents (account_id, address) VALUES ($1, $2) ON CONFLICT DO NOTHING", [
		accountId,
		address.toLowerCase(),
	]);
}

/** A bounce or complaint; too many pause the account's outbound mail for a day. Runs in the account's scope. */
export async function recordBounce(sql: Sql, accountId: string, now = Date.now()): Promise<void> {
	const { rows } = await sql.query<{ bounces: number; sent: number }>(
		"INSERT INTO mail_health (account_id, bounces, sent) VALUES ($1, 1, 0) ON CONFLICT (account_id) DO UPDATE SET bounces = mail_health.bounces + 1 RETURNING bounces, sent",
		[accountId],
	);
	const row = rows[0];
	if (row && row.sent >= BOUNCE_MIN_SENT && row.bounces / row.sent > BOUNCE_RATE)
		await sql.query("UPDATE mail_health SET paused_until = $1 WHERE account_id = $2", [now + PAUSE_MS, accountId]);
}

/** Whether mail to `recipient` may go now; records it when it may. Runs in the account's scope, in one transaction. */
export async function admitSend(
	sql: Sql,
	accountId: string,
	recipient: string,
	now = Date.now(),
): Promise<{ ok: true } | { ok: false; error: string }> {
	const address = recipient.toLowerCase();
	// The account's row, locked: this send's check and record are one step for every process.
	await sql.query("INSERT INTO mail_health (account_id) VALUES ($1) ON CONFLICT DO NOTHING", [accountId]);
	const health = (
		await sql.query<{ paused_until: string | null }>(
			"SELECT paused_until FROM mail_health WHERE account_id = $1 FOR UPDATE",
			[accountId],
		)
	).rows[0];
	if (health?.paused_until && Number(health.paused_until) > now)
		return { ok: false, error: "Outbound mail is paused after too many bounces; it resumes within a day." };
	const known =
		(await sql.query("SELECT 1 FROM mail_correspondents WHERE account_id = $1 AND address = $2", [accountId, address]))
			.rows.length > 0;
	const today = day(now);
	if (!known) {
		const already = await sql.query(
			"SELECT 1 FROM mail_sends WHERE account_id = $1 AND recipient = $2 AND day = $3 AND is_new",
			[accountId, address, today],
		);
		if (already.rows.length === 0) {
			const { rows } = await sql.query<{ n: string }>(
				"SELECT COUNT(DISTINCT recipient) AS n FROM mail_sends WHERE account_id = $1 AND day = $2 AND is_new",
				[accountId, today],
			);
			if (Number(rows[0]?.n ?? 0) >= NEW_RECIPIENTS_PER_DAY)
				return {
					ok: false,
					error: `Mail to people who have not written first is limited to ${NEW_RECIPIENTS_PER_DAY} a day.`,
				};
		}
	}
	await sql.query("INSERT INTO mail_sends (account_id, recipient, day, is_new, at) VALUES ($1, $2, $3, $4, $5)", [
		accountId,
		address,
		today,
		!known,
		now,
	]);
	await sql.query("UPDATE mail_health SET sent = sent + 1 WHERE account_id = $1", [accountId]);
	return { ok: true };
}

/** A new Message-ID on the mail domain. */
export const messageId = (domain: string) => `<${crypto.randomUUID()}@${domain}>`;

/** Threading headers for a reply: In-Reply-To the message, References its chain plus the message. */
export function threadHeaders(replyTo: string | undefined, references: string[] = []): Record<string, string> {
	if (!replyTo) return {};
	const chain = [...references.filter((ref) => ref !== replyTo), replyTo].slice(-20);
	return { "In-Reply-To": replyTo, References: chain.join(" ") };
}

/** Sends one mail for the account, within its limits. */
export async function sendMail(
	config: MailConfig,
	input: {
		accountId: string;
		from: string;
		to: string;
		subject: string;
		text: string;
		replyTo?: string;
		references?: string[];
		images?: OutboundImage[];
	},
): Promise<ChannelDelivery> {
	if (!config.sender) return { ok: false, error: "email sending is not set up", retryable: false };
	const admitted = await config.database.account(input.accountId, (sql) => admitSend(sql, input.accountId, input.to));
	if (!admitted.ok) return { ok: false, error: admitted.error, retryable: false };
	const id = messageId(config.domain);
	await config.sender.send({
		to: input.to,
		from: input.from,
		subject: input.subject,
		// A mail of only pictures still says what they are.
		text: input.text.trim() || (input.images ?? []).map((image) => `[Chart: ${image.alt}]`).join("\n"),
		headers: { "Message-ID": id, ...threadHeaders(input.replyTo, input.references) },
		...(input.images?.length
			? { attachments: input.images.map((image) => ({ filename: image.name, type: "image/png", content: image.png })) }
			: {}),
	});
	return { ok: true, messageId: id };
}

/** The email channel: a bot's reply goes from its own address to whoever wrote. */
export function emailSender(config: MailConfig): ChannelSender {
	return {
		async send(link: ChannelLink, message: ChannelOutbound): Promise<ChannelDelivery> {
			const from = await config.database.account(link.accountId, (sql) => botEmail(sql, link.botId));
			if (!from) return { ok: false, error: "the bot has no email address", retryable: false };
			// A reply's subject is "Re: …" of the mail it answers; a new mail keeps its own.
			const subject =
				message.replyTo && message.subject && !/^re:/i.test(message.subject)
					? `Re: ${message.subject}`
					: (message.subject ?? "Message from your bot");
			return sendMail(config, {
				accountId: link.accountId,
				from,
				to: link.externalChat,
				subject,
				text: message.text,
				...(message.images?.length ? { images: message.images } : {}),
				...(message.replyTo ? { replyTo: message.replyTo } : {}),
				...(message.references ? { references: message.references } : {}),
			});
		},
	};
}

const INBOUND_WINDOW_SECONDS = 5 * 60;

/**
 * A mail the forwarding Worker delivered to /hooks/email, when its signature is good (trust boundary: the hook). The
 * Worker signs `<timestamp>.<body>` with INBOUND_MAIL_SECRET as HMAC-SHA256 hex, in `x-mail-timestamp` and
 * `x-mail-signature`, within five minutes.
 */
export async function verifyInboundMail(
	request: Request,
	secret: string | undefined,
	now = Date.now(),
): Promise<{ from: string; to: string; raw: string } | undefined> {
	const timestamp = request.headers.get("x-mail-timestamp") ?? "";
	const signature = request.headers.get("x-mail-signature") ?? "";
	if (!secret || !/^\d+$/.test(timestamp) || Math.abs(now / 1000 - Number(timestamp)) > INBOUND_WINDOW_SECONDS)
		return undefined;
	const body = await request.text();
	if (!sameSignature(signature, await hmacHex(secret, `${timestamp}.${body}`))) return undefined;
	const mail = JSON.parse(body) as { from?: unknown; to?: unknown; raw?: unknown };
	return typeof mail.from === "string" && typeof mail.to === "string" && typeof mail.raw === "string"
		? { from: mail.from, to: mail.to, raw: mail.raw }
		: undefined;
}
