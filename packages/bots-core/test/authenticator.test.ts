// Authenticator codes from a login's authenticator key: RFC 6238's own test values, the setup key forms sites show,
// and values that are not keys.
import { expect, it } from "vitest";
import { authenticatorCode, authenticatorKey } from "../src/vault/authenticator.ts";

// RFC 6238 appendix B: the ASCII secret "12345678901234567890" (SHA-1), as base32.
const RFC_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

it("gives RFC 6238's codes for its test times", async () => {
	const key = authenticatorKey(`otpauth://totp/Example:alice?secret=${RFC_SECRET}&digits=8&issuer=Example`)!;
	expect(await authenticatorCode(key, 59_000)).toBe("94287082");
	expect(await authenticatorCode(key, 1_111_111_109_000)).toBe("07081804");
	expect(await authenticatorCode(key, 2_000_000_000_000)).toBe("69279037");
});

it("reads a bare setup key, in a field named for one, as six digits every 30 seconds", async () => {
	const key = authenticatorKey("gezd gnbv gy3t qojq gezd-gnbv-gy3t qojq", "Authenticator key")!;
	expect(key).toMatchObject({ algorithm: "SHA-1", digits: 6, period: 30 });
	expect(await authenticatorCode(key, 59_000)).toBe("287082");
	for (const field of ["one-time code", "2FA", "TOTP secret", "two-step"])
		expect(authenticatorKey(RFC_SECRET, field), field).toBeDefined();
	// A password of letters alone looks like a setup key: elsewhere it stays a password.
	expect(authenticatorKey("passwordpassword", "password")).toBeUndefined();
	expect(authenticatorKey(RFC_SECRET)).toBeUndefined();
});

it("keeps SHA-256 and a longer period from the link", async () => {
	const key = authenticatorKey(`otpauth://totp/x?secret=${RFC_SECRET}&algorithm=SHA256&period=60`)!;
	expect(key).toMatchObject({ algorithm: "SHA-256", digits: 6, period: 60 });
	expect(await authenticatorCode(key, 59_000)).toMatch(/^\d{6}$/);
});

it("reads passwords, names and broken links as no key", () => {
	for (const value of [
		"hunter2",
		"alice@example.com",
		"Correct-Horse-Battery-Staple",
		"ABCDEFG",
		"otpauth://hotp/x?secret=GEZDGNBVGY3TQOJQ",
		"otpauth://totp/x?secret=not-base32!",
		`otpauth://totp/x?secret=${RFC_SECRET}&digits=4`,
		`otpauth://totp/x?secret=${RFC_SECRET}&algorithm=MD5`,
	])
		expect(authenticatorKey(value, "authenticator"), value).toBeUndefined();
});
