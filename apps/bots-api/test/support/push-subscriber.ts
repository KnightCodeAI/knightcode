// A browser's push subscription for tests: its keys, and the decryption of what a push service would deliver to it
// (RFC 8291's aes128gcm), so a test reads each push's payload as the device would.
import { expect } from "vitest";

export interface PushSubscriber {
	publicRaw: Uint8Array<ArrayBuffer>;
	auth: Uint8Array<ArrayBuffer>;
	decrypt(body: Uint8Array): Promise<unknown>;
}

/** A fresh subscription's keys. */
export async function pushSubscriber(): Promise<PushSubscriber> {
	const keys = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
	const publicRaw = new Uint8Array((await crypto.subtle.exportKey("raw", keys.publicKey)) as ArrayBuffer);
	const auth = crypto.getRandomValues(new Uint8Array(16));
	const subscriber = { keys, publicRaw, auth };
	return { publicRaw, auth, decrypt: (body) => decrypt(subscriber, body) };
}

/** What the browser does: decrypt an aes128gcm push with the subscription's private key (RFC 8291). */
async function decrypt(subscriber: { keys: CryptoKeyPair; publicRaw: Uint8Array<ArrayBuffer>; auth: Uint8Array<ArrayBuffer> }, body: Uint8Array): Promise<unknown> {
	const encoder = new TextEncoder();
	const concat = (...parts: Uint8Array[]) => {
		const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
		let o = 0;
		for (const p of parts) out.set(p, (o += p.length) - p.length);
		return out;
	};
	const hkdf = async (salt: Uint8Array<ArrayBuffer>, ikm: Uint8Array<ArrayBuffer>, info: Uint8Array<ArrayBuffer>, bytes: number) => {
		const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
		return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, bytes * 8));
	};
	const salt = body.slice(0, 16);
	const idLength = body[20]!;
	const asPublic = body.slice(21, 21 + idLength);
	const sealed = body.slice(21 + idLength);
	const asKey = await crypto.subtle.importKey("raw", asPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
	const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: asKey }, subscriber.keys.privateKey, 256));
	const ikm = await hkdf(subscriber.auth, shared, concat(encoder.encode("WebPush: info\0"), subscriber.publicRaw, asPublic), 32);
	const cek = await hkdf(salt, ikm, encoder.encode("Content-Encoding: aes128gcm\0"), 16);
	const nonce = await hkdf(salt, ikm, encoder.encode("Content-Encoding: nonce\0"), 12);
	const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]);
	const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, key, sealed));
	expect(plain.at(-1)).toBe(2);
	return JSON.parse(new TextDecoder().decode(plain.slice(0, -1)));
}
