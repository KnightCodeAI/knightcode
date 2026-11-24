// The GitHub App's JWT from either form of its private key: GitHub hands out PKCS#1 ("BEGIN RSA PRIVATE KEY"), and a
// key converted to PKCS#8 ("BEGIN PRIVATE KEY") works too. Each JWT verifies with the app's public key.
import { createPublicKey, createVerify, generateKeyPairSync } from "node:crypto";
import { expect, it } from "vitest";
import { appJwt } from "../src/providers/source-control/github/index.ts";

const pair = (type: "pkcs1" | "pkcs8") =>
	generateKeyPairSync("rsa", {
		modulusLength: 2048,
		privateKeyEncoding: { type, format: "pem" },
		publicKeyEncoding: { type: "spki", format: "pem" },
	});

for (const type of ["pkcs1", "pkcs8"] as const)
	it(`signs the app's JWT with a ${type} private key`, async () => {
		const { privateKey, publicKey } = pair(type);
		const jwt = await appJwt("4242", privateKey, Date.UTC(2026, 10, 24));
		const [header, payload, signature] = jwt.split(".") as [string, string, string];
		expect(JSON.parse(Buffer.from(payload, "base64url").toString())).toMatchObject({ iss: "4242" });
		const verified = createVerify("RSA-SHA256")
			.update(`${header}.${payload}`)
			.verify(createPublicKey(publicKey), Buffer.from(signature, "base64url"));
		expect(verified).toBe(true);
	});
