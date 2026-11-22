// The passkey/webauthn provider: WebAuthn's ceremonies with @simplewebauthn/server (as the Worker's auth/passkeys.ts and
// payments/spend-approvals.ts did): options for registering a passkey and for signing in, and checks of the browser's
// answers against them. Storing challenges and passkeys is the caller's. It imports no other provider.
import {
	generateAuthenticationOptions,
	generateRegistrationOptions,
	verifyAuthenticationResponse,
	verifyRegistrationResponse,
} from "@simplewebauthn/server";

const RP_NAME = "KnightCode Bots";

type AuthenticationJSON = Parameters<typeof verifyAuthenticationResponse>[0]["response"];
type RegistrationJSON = Parameters<typeof verifyRegistrationResponse>[0]["response"];
type Transport = "ble" | "cable" | "hybrid" | "internal" | "nfc" | "smart-card" | "usb";

/** Options for the browser to register a passkey to `accountId` on `origin`, leaving out the ones it already has. */
export async function registrationOptions(input: {
	origin: string;
	accountId: string;
	existing: { id: string; transports?: string[] }[];
}): Promise<{ challenge: string } & Record<string, unknown>> {
	return generateRegistrationOptions({
		rpName: RP_NAME,
		rpID: new URL(input.origin).hostname,
		userName: input.accountId,
		userID: new TextEncoder().encode(input.accountId),
		attestationType: "none",
		excludeCredentials: input.existing.map((key) => ({
			id: key.id,
			...(key.transports ? { transports: key.transports as Transport[] } : {}),
		})),
		authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
	}) as unknown as Promise<{ challenge: string } & Record<string, unknown>>;
}

/** Options for the browser to sign in with any passkey of this site. */
export async function authenticationOptions(origin: string): Promise<{ challenge: string } & Record<string, unknown>> {
	return generateAuthenticationOptions({
		rpID: new URL(origin).hostname,
		userVerification: "preferred",
	}) as unknown as Promise<{ challenge: string } & Record<string, unknown>>;
}

/** The new passkey a registration answer carries, if it answers `challenge` on `origin`. Any malformed answer is a no. */
export async function verifyRegistration(input: {
	response: unknown;
	challenge: string;
	origin: string;
}): Promise<{ id: string; publicKey: Uint8Array; counter: number; transports: string[] } | undefined> {
	try {
		const result = await verifyRegistrationResponse({
			response: input.response as RegistrationJSON,
			expectedChallenge: input.challenge,
			expectedOrigin: input.origin,
			expectedRPID: new URL(input.origin).hostname,
		});
		if (!result.verified) return undefined;
		const { credential } = result.registrationInfo;
		return {
			id: credential.id,
			publicKey: credential.publicKey,
			counter: credential.counter,
			transports: credential.transports ?? [],
		};
	} catch {
		return undefined;
	}
}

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
			response: input.assertion as AuthenticationJSON,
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
