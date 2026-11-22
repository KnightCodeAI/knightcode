// Passkeys (spec section 21): registering one to a signed-in account, and signing in with one. Each ceremony's
// challenge is stored for five minutes and spent once. Copied from the Worker's auth/passkeys.ts; its edges changed to
// the system scope over Postgres and the webauthn provider.
import { base64url, fromBase64url } from "@knightcode/bots-core/auth";
import type { Database } from "@knightcode/bots-ports";
import {
	authenticationOptions,
	registrationOptions,
	verifyPasskeyAssertion,
	verifyRegistration,
} from "../providers/passkey/webauthn/index.ts";

const CHALLENGE_TTL_MS = 5 * 60_000;

/**
 * Options for the browser's WebAuthn call: registration when `accountId` is given (a signed-in account adding a
 * passkey), sign-in otherwise (any passkey for this site).
 */
export async function beginPasskey(database: Database, origin: string, accountId?: string): Promise<unknown> {
	return database.system("passkey: begin", async (sql) => {
		const options = accountId
			? await registrationOptions({
					origin,
					accountId,
					existing: (
						await sql.query<{ id: string; transports: string | null }>(
							"SELECT id, transports FROM passkeys WHERE account_id = $1",
							[accountId],
						)
					).rows.map((row) => ({ id: row.id, ...(row.transports ? { transports: JSON.parse(row.transports) } : {}) })),
				})
			: await authenticationOptions(origin);
		await sql.query("INSERT INTO passkey_challenges (challenge, account_id, expires_at) VALUES ($1, $2, $3)", [
			options.challenge,
			accountId ?? null,
			Date.now() + CHALLENGE_TTL_MS,
		]);
		return options;
	});
}

/** Finishes a ceremony: the account the passkey belongs to (now registered, or signing in), or undefined. */
export async function finishPasskey(
	database: Database,
	origin: string,
	response: unknown,
): Promise<string | undefined> {
	const body = response as
		{ id?: string; response?: { clientDataJSON?: string; attestationObject?: string } } | undefined;
	const challenge = challengeOf(body?.response?.clientDataJSON);
	const id = body?.id;
	if (!id || !challenge) return undefined;
	return database.system("passkey: finish", async (sql) => {
		const stored = (
			await sql.query<{ account_id: string | null }>(
				"DELETE FROM passkey_challenges WHERE challenge = $1 AND expires_at > $2 RETURNING account_id",
				[challenge, Date.now()],
			)
		).rows[0];
		if (!stored) return undefined;
		if (body?.response?.attestationObject) {
			// Registration needs the signed-in account the challenge was issued to.
			if (!stored.account_id) return undefined;
			const key = await verifyRegistration({ response, challenge, origin });
			if (!key) return undefined;
			await sql.query(
				"INSERT INTO passkeys (id, account_id, public_key, counter, transports, name, created_at) VALUES ($1, $2, decode($3, 'hex'), $4, $5, $6, $7)",
				[
					key.id,
					stored.account_id,
					Buffer.from(key.publicKey).toString("hex"),
					key.counter,
					JSON.stringify(key.transports),
					"Passkey",
					Date.now(),
				],
			);
			return stored.account_id;
		}
		const key = (
			await sql.query<{ account_id: string; public_key: Buffer; counter: string }>(
				"SELECT account_id, public_key, counter FROM passkeys WHERE id = $1",
				[id],
			)
		).rows[0];
		if (!key) return undefined;
		const verified = await verifyPasskeyAssertion({
			assertion: response,
			challenge,
			origin,
			passkey: { id, publicKey: new Uint8Array(key.public_key), counter: Number(key.counter) },
		});
		if (!verified) return undefined;
		await sql.query("UPDATE passkeys SET counter = $1 WHERE id = $2", [verified.newCounter, id]);
		return key.account_id;
	});
}

/** The challenge inside a base64url clientDataJSON, as the browser echoed it. */
function challengeOf(clientDataJSON: string | undefined): string | undefined {
	if (!clientDataJSON) return undefined;
	try {
		const data = JSON.parse(new TextDecoder().decode(fromBase64url(clientDataJSON))) as { challenge?: string };
		return typeof data.challenge === "string" ? base64url(fromBase64url(data.challenge)) : undefined;
	} catch {
		return undefined;
	}
}
