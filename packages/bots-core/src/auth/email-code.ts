// Sign-in with a one-time email code (spec section 4): six digits, good for ten minutes. Only a keyed hash of the code
// is stored; a new request replaces the old code. At most one code a minute and five an hour per address, and five
// wrong tries per hour whatever the number of codes: each try is counted atomically before it is compared. Copied from
// the Worker's auth/email-code.ts; its edges changed from D1 to `Database` and from the send_email binding to `send`
// (the mail port lands in phase 3b; until then sending a code is refused, as the Worker without its binding does).
import type { Database } from "@knightcode/bots-ports";
import { accountForIdentity, maySignIn, type Signups, SignupsClosed } from "./accounts.ts";
import { hmac } from "./util.ts";

const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const RESEND_AFTER_MS = 60_000;
const SENDS_PER_HOUR = 5;
const HOUR_MS = 60 * 60 * 1000;

export class TooManyCodes extends Error {
	constructor() {
		super("too many codes; wait a little before asking again");
		this.name = "TooManyCodes";
	}
}
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Sends one message; the mail port's shape, as far as sign-in needs it. */
export type SendMail = (message: { to: string; subject: string; text: string }) => Promise<void>;

const normalize = (email: string) => email.trim().toLowerCase();
const codeHash = (secret: string, email: string, code: string) => hmac(secret, `email-code:${email}:${code}`);

/** Six uniformly random digits (rejection sampling, so no digit is likelier than another). */
function sixDigits(): string {
	const limit = 4_294_000_000; // the largest multiple of 1,000,000 below 2^32
	for (;;) {
		const [value] = crypto.getRandomValues(new Uint32Array(1));
		if (value! < limit) return String(value! % 1_000_000).padStart(6, "0");
	}
}

/** Sends a new code to `email`. Throws on an address that is not one, and when no mail can be sent. */
export async function sendEmailCode(
	db: Database,
	secret: string,
	send: SendMail | undefined,
	email: string,
	signups: Signups = { open: true },
): Promise<void> {
	const address = normalize(email);
	if (!EMAIL.test(address)) throw new Error("not an email address");
	if (!send) throw new Error("email sending is not set up");
	// No mail to an address that could not sign in anyway.
	if (!(await db.system("may sign in", (sql) => maySignIn(sql, signups, address)))) throw new SignupsClosed();
	const code = sixDigits();
	const now = Date.now();
	// One statement decides and records the send: a fresh hour starts the counts over; otherwise it is refused when the
	// last code is under a minute old or the hour's five are used. Attempts carry over within the hour.
	const { rows } = await db.system("email code", async (sql) =>
		sql.query<{ email: string }>(
			`INSERT INTO email_codes (email, code_hash, expires_at, attempts, sent_at, sends, window_start) VALUES ($1, $2, $3, 0, $4, 1, $4)
			 ON CONFLICT (email) DO UPDATE SET
			   code_hash = excluded.code_hash,
			   expires_at = excluded.expires_at,
			   attempts = CASE WHEN email_codes.window_start <= $4 - $5 THEN 0 ELSE email_codes.attempts END,
			   sends = CASE WHEN email_codes.window_start <= $4 - $5 THEN 1 ELSE email_codes.sends + 1 END,
			   window_start = CASE WHEN email_codes.window_start <= $4 - $5 THEN $4 ELSE email_codes.window_start END,
			   sent_at = $4
			 WHERE email_codes.sent_at <= $4 - $6 AND (email_codes.window_start <= $4 - $5 OR email_codes.sends < $7)
			 RETURNING email`,
			[
				address,
				await codeHash(secret, address, code),
				now + CODE_TTL_MS,
				now,
				HOUR_MS,
				RESEND_AFTER_MS,
				SENDS_PER_HOUR,
			],
		),
	);
	if (rows.length === 0) throw new TooManyCodes();
	await send({
		to: address,
		subject: `${code} is your KnightCode Bots sign-in code`,
		text: `Your sign-in code is ${code}. It works for 10 minutes. If you did not ask for it, ignore this email.`,
	});
}

/** The account the code signs into (created on first sign-in), or undefined for a wrong, used or expired code. */
export async function verifyEmailCode(
	db: Database,
	secret: string,
	email: string,
	code: string,
	signups: Signups = { open: true },
): Promise<string | undefined> {
	const address = normalize(email);
	if (!/^\d{6}$/.test(code)) return undefined;
	return db.system("verify email code", async (sql) => {
		// The try is counted before the code is compared, in one statement: concurrent guesses each use one of the five.
		const { rows } = await sql.query<{ code_hash: string }>(
			"UPDATE email_codes SET attempts = attempts + 1 WHERE email = $1 AND attempts < $2 AND expires_at > $3 RETURNING code_hash",
			[address, MAX_ATTEMPTS, Date.now()],
		);
		const row = rows[0];
		if (!row) return undefined;
		if ((await codeHash(secret, address, code)) !== row.code_hash) return undefined;
		// Spent before signing in, so a code works once even when two requests race.
		const spent = await sql.query("DELETE FROM email_codes WHERE email = $1 AND code_hash = $2", [
			address,
			row.code_hash,
		]);
		if (spent.rowCount !== 1) return undefined;
		const identity = { provider: "email", subject: address, email: address, emailVerified: true };
		try {
			return (await accountForIdentity(sql, identity, signups)).accountId;
		} catch (error) {
			// Refused before anything was written: the code stays spent.
			if (error instanceof SignupsClosed) return undefined;
			throw error;
		}
	});
}
