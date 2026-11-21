// Tests only. Object storage for tests: an in-memory store, and the S3 server tests may use (BOTS_TEST_S3_URL, for
// example SeaweedFS from compose: `http://<access key>:<secret>@127.0.0.1:8333/<bucket>`), with the behaviour both
// must have checked by one suite (`objectStorageConformance`), so code tested on the memory store holds on S3.
import { randomUUID } from "node:crypto";
import type { ObjectStorage } from "@knightcode/bots-ports";
import { expect, it } from "vitest";
import { createS3ObjectStorage } from "../providers/object-storage/s3/index.ts";

/** An object store held in memory, for tests and for nothing else. */
export function memoryObjectStorage(): ObjectStorage & { keys(): string[] } {
	const objects = new Map<string, Uint8Array>();
	return {
		keys: () => [...objects.keys()].sort(),
		async put(key, body) {
			const pieces: Uint8Array[] = [];
			if (body instanceof Uint8Array) pieces.push(body.slice());
			else for await (const piece of body) pieces.push(piece.slice());
			objects.set(key, Buffer.concat(pieces));
		},
		async get(key) {
			const bytes = objects.get(key);
			return (
				bytes &&
				(async function* () {
					yield bytes.slice();
				})()
			);
		},
		has: async (key) => objects.has(key),
		async *list(prefix) {
			for (const key of [...objects.keys()].sort()) if (key.startsWith(prefix)) yield key;
		},
		async delete(keys) {
			for (const key of keys) objects.delete(key);
		},
	};
}

/** The test S3 URL, or undefined when tests needing it should skip. */
export const testS3Url = process.env.BOTS_TEST_S3_URL?.trim() || undefined;

/** A store on the test S3 server under a fresh prefix, so test files never see each other's objects. */
export function testS3ObjectStorage(): ObjectStorage {
	if (!testS3Url) throw new Error("BOTS_TEST_S3_URL is not set");
	const url = new URL(testS3Url);
	return createS3ObjectStorage({
		endpoint: `${url.protocol}//${url.host}`,
		bucket: url.pathname.replace(/^\/+|\/+$/g, ""),
		region: "us-east-1",
		accessKeyId: decodeURIComponent(url.username),
		secretAccessKey: decodeURIComponent(url.password),
		pathStyle: true,
		prefix: `test-${randomUUID()}/`,
	});
}

/** The behaviour every ObjectStorage keeps, as vitest cases; call inside a `describe`. */
export function objectStorageConformance(open: () => ObjectStorage): void {
	const bytesOf = async (source: AsyncIterable<Uint8Array> | undefined) => {
		if (!source) return undefined;
		const pieces: Uint8Array[] = [];
		for await (const piece of source) pieces.push(piece);
		return new Uint8Array(Buffer.concat(pieces));
	};
	const listed = async (storage: ObjectStorage, prefix: string) => {
		const keys: string[] = [];
		for await (const key of storage.list(prefix)) keys.push(key);
		return keys.sort();
	};

	it("stores, replaces and reads back an object byte for byte", async () => {
		const storage = open();
		await storage.put("a/one", new TextEncoder().encode("first"));
		await storage.put("a/one", new TextEncoder().encode("second"));
		expect(new TextDecoder().decode(await bytesOf(await storage.get("a/one")))).toBe("second");
		expect(await storage.has("a/one")).toBe(true);
	});

	it("answers undefined and false for an object that does not exist", async () => {
		const storage = open();
		expect(await storage.get("nothing/here")).toBeUndefined();
		expect(await storage.has("nothing/here")).toBe(false);
	});

	it("stores an empty object and a streamed one larger than an upload part", async () => {
		const storage = open();
		await storage.put("empty", new Uint8Array(0));
		expect((await bytesOf(await storage.get("empty")))?.length).toBe(0);
		const size = 17 * 1024 * 1024 + 123;
		const source = async function* () {
			for (let sent = 0; sent < size;) {
				const piece = new Uint8Array(Math.min(1_000_003, size - sent)).fill(sent % 251);
				sent += piece.length;
				yield piece;
			}
		};
		await storage.put("big", source());
		const back = await bytesOf(await storage.get("big"));
		expect(back?.length).toBe(size);
		expect(back?.[0]).toBe(0);
		expect(back?.[size - 1]).toBe((Math.floor((size - 1) / 1_000_003) * 1_000_003) % 251);
	}, 60_000);

	it("lists every key under a prefix and deletes them, a missing key being no error", async () => {
		const storage = open();
		for (const key of ["p/1", "p/2", "p/sub/3", "q/4"]) await storage.put(key, new Uint8Array([1]));
		expect(await listed(storage, "p/")).toEqual(["p/1", "p/2", "p/sub/3"]);
		await storage.delete(["p/1", "p/sub/3", "p/never"]);
		expect(await listed(storage, "p/")).toEqual(["p/2"]);
		expect(await listed(storage, "q/")).toEqual(["q/4"]);
	});
}
