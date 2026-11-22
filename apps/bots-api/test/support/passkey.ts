// A software passkey for tests: an ES256 key whose public half is stored as the account's passkey (COSE, as a browser
// registers it), and assertions signed with it the way an authenticator signs them (WebAuthn level 2: the authenticator
// data, then a signature over it and the client data's hash). The server verifies them with the real library, so a
// purchase is confirmed in a test exactly as in the browser.
import { base64url, fromBase64url } from "@knightcode/bots-core/auth";

export interface TestPasskey {
	id: string;
	/** The public key as COSE (what the `passkeys` table stores). */
	publicKey: Uint8Array;
	/** An assertion for `challenge` (base64url) made on `origin`. */
	assert(challenge: string, origin: string): Promise<unknown>;
	/** A registration answer for `challenge` made on `origin`: the public key, attested with format "none". */
	register(challenge: string, origin: string): Promise<unknown>;
}

/** A new passkey. */
export async function testPasskey(): Promise<TestPasskey> {
	const keys = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
	const raw = new Uint8Array((await crypto.subtle.exportKey("raw", keys.publicKey)) as ArrayBuffer);
	const id = base64url(crypto.getRandomValues(new Uint8Array(16)));
	let counter = 0;
	const publicKey = coseKey(raw.slice(1, 33), raw.slice(33, 65));
	return {
		id,
		publicKey,
		async register(challenge, origin) {
			const clientData = new TextEncoder().encode(JSON.stringify({ type: "webauthn.create", challenge, origin, crossOrigin: false }));
			const rpIdHash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(new URL(origin).hostname)));
			const credentialId = fromBase64url(id);
			// User present, user verified, attested credential data; counter 0; an all-zero AAGUID.
			const authData = concat(
				rpIdHash,
				Uint8Array.of(0x45),
				Uint8Array.of(0, 0, 0, 0),
				new Uint8Array(16),
				Uint8Array.of(credentialId.length >>> 8, credentialId.length & 0xff),
				credentialId,
				publicKey,
			);
			// CBOR: { "fmt": "none", "attStmt": {}, "authData": bytes }.
			const text = (value: string) => concat(Uint8Array.of(0x60 + value.length), new TextEncoder().encode(value));
			const attestationObject = concat(
				Uint8Array.of(0xa3),
				text("fmt"),
				text("none"),
				text("attStmt"),
				Uint8Array.of(0xa0),
				text("authData"),
				Uint8Array.of(0x58, authData.length),
				authData,
			);
			return {
				id,
				rawId: id,
				type: "public-key",
				response: { clientDataJSON: base64url(clientData), attestationObject: base64url(attestationObject), transports: ["internal"] },
				clientExtensionResults: {},
			};
		},
		async assert(challenge, origin) {
			const clientData = new TextEncoder().encode(JSON.stringify({ type: "webauthn.get", challenge, origin, crossOrigin: false }));
			const rpIdHash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(new URL(origin).hostname)));
			counter++;
			// User present and user verified; the signature count big-endian.
			const authenticatorData = concat(rpIdHash, Uint8Array.of(0x05), Uint8Array.of(counter >>> 24, counter >>> 16, counter >>> 8, counter));
			const clientHash = new Uint8Array(await crypto.subtle.digest("SHA-256", clientData));
			const signature = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, concat(authenticatorData, clientHash)));
			return {
				id,
				rawId: id,
				type: "public-key",
				response: {
					clientDataJSON: base64url(clientData),
					authenticatorData: base64url(authenticatorData),
					signature: base64url(derSignature(signature)),
				},
				clientExtensionResults: {},
			};
		},
	};
}

/** An EC2 P-256 key as CBOR: { 1: 2 (EC2), 3: -7 (ES256), -1: 1 (P-256), -2: x, -3: y }. */
function coseKey(x: Uint8Array, y: Uint8Array): Uint8Array {
	return concat(Uint8Array.of(0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20), x, Uint8Array.of(0x22, 0x58, 0x20), y);
}

/** WebCrypto's raw r||s signature as the ASN.1 DER sequence WebAuthn carries. */
function derSignature(raw: Uint8Array): Uint8Array {
	const integer = (bytes: Uint8Array) => {
		let start = 0;
		while (start < bytes.length - 1 && bytes[start] === 0) start++;
		const trimmed = bytes.slice(start);
		const body = trimmed[0]! & 0x80 ? concat(Uint8Array.of(0), trimmed) : trimmed;
		return concat(Uint8Array.of(0x02, body.length), body);
	};
	const sequence = concat(integer(raw.slice(0, 32)), integer(raw.slice(32)));
	return concat(Uint8Array.of(0x30, sequence.length), sequence);
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
}
