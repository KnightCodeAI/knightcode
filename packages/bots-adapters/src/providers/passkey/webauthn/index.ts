// The passkey/webauthn provider: checks a WebAuthn assertion's signature against a stored passkey, with
// @simplewebauthn/server (as the Worker's payments/spend-approvals.ts did). It imports no other provider.
import { verifyAuthenticationResponse } from "@simplewebauthn/server";

/**
 * Whether `assertion` is signed by `passkey` for `challenge` on `origin` (its host is the relying party), with the user
 * verified; the passkey's new counter when it is. Any malformed assertion is a no.
 */
export async function verifyPasskeyAssertion(input: {
	assertion: unknown;
	challenge: string;
	origin: string;
	passkey: { id: string; publicKey: Uint8Array; counter: number };
}): Promise<{ newCounter: number } | undefined> {
	try {
		const result = await verifyAuthenticationResponse({
			response: input.assertion as Parameters<typeof verifyAuthenticationResponse>[0]["response"],
			expectedChallenge: input.challenge,
			expectedOrigin: input.origin,
			expectedRPID: new URL(input.origin).hostname,
			credential: {
				id: input.passkey.id,
				publicKey: new Uint8Array(input.passkey.publicKey),
				counter: input.passkey.counter,
			},
			requireUserVerification: true,
		});
		return result.verified ? { newCounter: result.authenticationInfo.newCounter } : undefined;
	} catch {
		return undefined;
	}
}
