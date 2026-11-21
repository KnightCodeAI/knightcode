// The object store bots-core keeps file bodies and computer saves in, without naming a vendor: keys to bytes. An S3
// bucket (Railway, R2, SeaweedFS in compose) implements it in bots-adapters; tests use an in-memory one.

/** Keys to bytes. Keys are `/`-separated paths; a prefix lists or deletes a whole folder. */
export interface ObjectStorage {
	/** Writes the whole body as one object, replacing any object with that key. */
	put(key: string, body: Uint8Array | AsyncIterable<Uint8Array>): Promise<void>;
	/** The object's bytes as a stream, or undefined when there is no object with that key. */
	get(key: string): Promise<AsyncIterable<Uint8Array> | undefined>;
	/** Whether an object with that key exists. */
	has(key: string): Promise<boolean>;
	/** Every key under `prefix`. */
	list(prefix: string): AsyncIterable<string>;
	/** Deletes the objects; a missing key is not an error. */
	delete(keys: readonly string[]): Promise<void>;
}
