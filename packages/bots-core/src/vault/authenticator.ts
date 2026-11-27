// Authenticator codes (time-based one-time passwords, RFC 6238): a login may keep a site's authenticator key as one of
// its fields (the otpauth:// link a site's setup QR code holds, or the base32 setup key it shows beside it). Filling
// that field types the code the key gives now, so a bot gets past a site's two-step check without the owner's phone,
// and neither the key nor the code ever reaches the model.

export interface AuthenticatorKey {
	secret: Uint8Array;
	algorithm: "SHA-1" | "SHA-256" | "SHA-512";
	digits: number;
	period: number;
}

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** The bytes of a base32 setup key (spaces, dashes and padding allowed), or undefined when it is not one. */
function base32(text: string): Uint8Array | undefined {
	const clean = text.replace(/[\s-]/g, "").replace(/=+$/, "").toUpperCase();
	// At least 80 bits, as authenticator apps require, and only whole characters' worth of bits.
	if (
		clean.length < 16 ||
		clean.length > 256 ||
		!/^[A-Z2-7]+$/.test(clean) ||
		![0, 2, 4, 5, 7].includes(clean.length % 8)
	)
		return undefined;
	const bytes: number[] = [];
	let buffer = 0;
	let bits = 0;
	for (const char of clean) {
		buffer = (buffer << 5) | BASE32.indexOf(char);
		bits += 5;
		if (bits >= 8) {
			bits -= 8;
			bytes.push((buffer >> bits) & 0xff);
		}
	}
	return new Uint8Array(bytes);
}

const ALGORITHMS = { SHA1: "SHA-1", SHA256: "SHA-256", SHA512: "SHA-512" } as const;

/** A login field whose name says it holds the site's authenticator key ("authenticator", "2FA", "one-time code"). */
export const AUTHENTICATOR_FIELD = /authenticator|one[- ]?time|\b(?:otp|totp|2fa|mfa)\b|two[- ]?(?:factor|step)/i;

/**
 * A login field's value read as an authenticator key, or undefined when it is anything else (a password, a name). An
 * otpauth:// link is a key wherever it is kept; a bare setup key only in a field named for one (`field`), since a
 * password of letters alone can look like one.
 */
export function authenticatorKey(value: string, field?: string): AuthenticatorKey | undefined {
	const text = value.trim();
	if (!/^otpauth:\/\//i.test(text)) {
		if (field === undefined || !AUTHENTICATOR_FIELD.test(field)) return undefined;
		const secret = base32(text);
		return secret ? { secret, algorithm: "SHA-1", digits: 6, period: 30 } : undefined;
	}
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		return undefined;
	}
	if (url.hostname.toLowerCase() !== "totp") return undefined;
	const secret = base32(url.searchParams.get("secret") ?? "");
	const algorithm = ALGORITHMS[(url.searchParams.get("algorithm") ?? "SHA1").toUpperCase() as keyof typeof ALGORITHMS];
	const digits = Number(url.searchParams.get("digits") ?? 6);
	const period = Number(url.searchParams.get("period") ?? 30);
	if (!secret || !algorithm || ![6, 7, 8].includes(digits) || !Number.isInteger(period) || period < 1 || period > 300)
		return undefined;
	return { secret, algorithm, digits, period };
}

/** The code the key gives at `now`. */
export async function authenticatorCode(key: AuthenticatorKey, now = Date.now()): Promise<string> {
	const counter = new DataView(new ArrayBuffer(8));
	counter.setBigUint64(0, BigInt(Math.floor(now / 1000 / key.period)));
	const hmacKey = await crypto.subtle.importKey(
		"raw",
		key.secret as Uint8Array<ArrayBuffer>,
		{ name: "HMAC", hash: key.algorithm },
		false,
		["sign"],
	);
	const digest = new Uint8Array(await crypto.subtle.sign("HMAC", hmacKey, counter.buffer));
	const offset = digest[digest.length - 1]! & 0x0f;
	const binary =
		((digest[offset]! & 0x7f) << 24) | (digest[offset + 1]! << 16) | (digest[offset + 2]! << 8) | digest[offset + 3]!;
	return String(binary % 10 ** key.digits).padStart(key.digits, "0");
}
