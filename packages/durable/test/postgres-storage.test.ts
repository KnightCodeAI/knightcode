// PostgresStorage against durable's storage conformance suite, on a real Postgres. Skipped without
// DURABLE_TEST_POSTGRES_URL (an owner login on a server where it may create databases); each case gets a storage key of
// its own in one database created for this file, and a second suite reopens the storage after every commit.
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@knightcode/chord/context";
import { registerStorageConformance } from "@knightcode/durable/testing";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { idFromNumber } from "../src/ids.ts";
import {
	type PostgresDatabase,
	type PostgresExecutor,
	POSTGRES_SCHEMA_VERSIONS,
	PostgresStorage,
} from "../src/storage/postgres/index.ts";
import { commitWrites } from "../src/testing/commit-writes.ts";
import type {
	CommitResult,
	ConversationId,
	DocumentId,
	EntryId,
	Id,
	Seq,
	Storage,
	StorageWrite,
} from "../src/types.ts";
import { ROOT_CONVERSATION_ID } from "../src/types.ts";

const context = BACKGROUND_CONTEXT;
const serverUrl = process.env.DURABLE_TEST_POSTGRES_URL?.trim() || undefined;
const databaseName = `durable_test_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
let pool: pg.Pool | undefined;

/** A node-postgres pool as the storage's database; `close` leaves the shared test pool open. */
function poolDatabase(target: pg.Pool): PostgresDatabase {
	const executor = (client: pg.Pool | pg.PoolClient): PostgresExecutor => ({
		query: async (sql, params) => (await client.query(sql, params as unknown[])).rows,
	});
	return {
		...executor(target),
		async transaction(callback) {
			const client = await target.connect();
			// A connection whose rollback failed is broken: it is destroyed instead of going back to the pool.
			let broken: Error | undefined;
			try {
				await client.query("BEGIN");
				const result = await callback(executor(client));
				await client.query("COMMIT");
				return result;
			} catch (error) {
				try {
					await client.query("ROLLBACK");
				} catch (rollbackError) {
					broken = rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError));
					throw new AggregateError([error, rollbackError], "Rollback failed");
				}
				throw error;
			} finally {
				client.release(broken);
			}
		},
		close: async () => undefined,
	};
}

const openStorage = (storageKey: string) => PostgresStorage.open(poolDatabase(pool!), { storageKey });

beforeAll(async () => {
	if (!serverUrl) return;
	const server = new pg.Client({ connectionString: serverUrl });
	await server.connect();
	await server.query(`CREATE DATABASE ${databaseName}`);
	await server.end();
	const url = new URL(serverUrl);
	url.pathname = `/${databaseName}`;
	pool = new pg.Pool({ connectionString: url.toString(), max: 8 });
	for (const { statements } of POSTGRES_SCHEMA_VERSIONS)
		for (const statement of statements) await pool.query(statement);
}, 60_000);

afterAll(async () => {
	if (!serverUrl) return;
	await pool?.end();
	const server = new pg.Client({ connectionString: serverUrl });
	await server.connect();
	await server.query(`DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`);
	await server.end();
});

/** Reopens the storage after every commit, so each later read comes from what Postgres stored. */
class ReopeningStorage implements Storage {
	private current: PostgresStorage;
	private readonly storageKey: string;
	private closed = false;

	constructor(current: PostgresStorage, storageKey: string) {
		this.current = current;
		this.storageKey = storageKey;
	}

	async commit(
		batches: readonly (readonly StorageWrite[])[],
		receive: (index: number, seq: Seq) => void,
		commitContext: Context,
	): Promise<CommitResult> {
		if (this.closed) return this.current.commit(batches, receive, commitContext);
		try {
			return await this.current.commit(batches, receive, commitContext);
		} finally {
			await this.current.close(context);
			this.current = await openStorage(this.storageKey);
		}
	}

	mintId<I extends Id<string>>(): Promise<I> {
		return this.current.mintId<I>();
	}
	conversation: Storage["conversation"] = (id, readContext) => this.current.conversation(id, readContext);
	scanConversations: Storage["scanConversations"] = (query, limit, cursor, readContext) =>
		this.current.scanConversations(query, limit, cursor, readContext);
	entry(id: EntryId, readContext: Context): ReturnType<Storage["entry"]>;
	entry(conversationId: ConversationId, id: EntryId, readContext: Context): ReturnType<Storage["entry"]>;
	entry(idOrConversationId: EntryId | ConversationId, idOrContext: EntryId | Context, readContext?: Context) {
		if (readContext === undefined) {
			return this.current.entry(idFromNumber<EntryId>(idOrConversationId), idOrContext as Context);
		}
		if (typeof idOrContext !== "number") throw new TypeError("Storage.entry() requires an entry ID");
		return this.current.entry(
			idFromNumber<ConversationId>(idOrConversationId),
			idFromNumber<EntryId>(idOrContext),
			readContext,
		);
	}
	findLatestHeadMarker: Storage["findLatestHeadMarker"] = (conversationId, at, readContext) =>
		this.current.findLatestHeadMarker(conversationId, at, readContext);
	scanEntries: Storage["scanEntries"] = (query, limit, cursor, readContext) =>
		this.current.scanEntries(query, limit, cursor, readContext);
	task: Storage["task"] = (id, readContext) => this.current.task(id, readContext);
	scanTasks: Storage["scanTasks"] = (query, limit, cursor, readContext) =>
		this.current.scanTasks(query, limit, cursor, readContext);
	submission: Storage["submission"] = (id, readContext) => this.current.submission(id, readContext);
	scanSubmissions: Storage["scanSubmissions"] = (query, limit, cursor, readContext) =>
		this.current.scanSubmissions(query, limit, cursor, readContext);
	submissionByRequest: Storage["submissionByRequest"] = (conversationId, requestId, readContext) =>
		this.current.submissionByRequest(conversationId, requestId, readContext);
	findDocument: Storage["findDocument"] = (address, at, readContext) =>
		this.current.findDocument(address, at, readContext);
	document: Storage["document"] = (id, at, readContext) => this.current.document(id, at, readContext);
	scanDocuments: Storage["scanDocuments"] = (query, limit, cursor, readContext) =>
		this.current.scanDocuments(query, limit, cursor, readContext);

	async close(closeContext: Parameters<Storage["close"]>[0]): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		await this.current.close(closeContext);
	}
}

const runner = serverUrl ? { describe, expect, it } : { describe: describe.skip, expect, it };

registerStorageConformance(runner, "PostgresStorage", async (use) => {
	const storage = await openStorage(randomUUID());
	try {
		await use(storage);
	} finally {
		await storage.close(context);
	}
});

registerStorageConformance(runner, "PostgresStorage across reopen", async (use) => {
	const key = randomUUID();
	const storage = new ReopeningStorage(await openStorage(key), key);
	try {
		await use(storage);
	} finally {
		await storage.close(context);
	}
});

describe.skipIf(!serverUrl)("PostgresStorage storage keys", () => {
	it("keeps storages with different keys apart in the same tables", async () => {
		const first = await openStorage(randomUUID());
		const second = await openStorage(randomUUID());
		try {
			await commitWrites(first, [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }], context);
			expect(await second.conversation(ROOT_CONVERSATION_ID, context)).toBeUndefined();
			// The same IDs are free in the other storage.
			await commitWrites(second, [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }], context);
			const entryId = await first.mintId<EntryId>();
			expect(await second.mintId<EntryId>()).toBe(entryId);
		} finally {
			await first.close(context);
			await second.close(context);
		}
	});

	it("continues IDs and sequences across reopen", async () => {
		const key = randomUUID();
		const first = await openStorage(key);
		await commitWrites(first, [{ type: "conversation", value: { id: ROOT_CONVERSATION_ID } }], context);
		const entryId = await first.mintId<EntryId>();
		const firstSeq = await commitWrites(
			first,
			[{ type: "entry", value: { id: entryId, conversationId: ROOT_CONVERSATION_ID, kind: "message" } }],
			context,
		);
		await first.close(context);
		const again = await openStorage(key);
		try {
			expect(await again.mintId<EntryId>()).toBeGreaterThan(entryId);
			const nextSeq = await commitWrites(
				again,
				[
					{
						type: "entry",
						value: { id: await again.mintId<EntryId>(), conversationId: ROOT_CONVERSATION_ID, kind: "message" },
					},
				],
				context,
			);
			expect(nextSeq).toBeGreaterThan(firstSeq);
		} finally {
			await again.close(context);
		}
	});

	it("refuses to open without a key", async () => {
		await expect(openStorage("")).rejects.toThrow("storage key");
	});
});

describe.skipIf(!serverUrl)("PostgresStorage document reads", () => {
	it("reads a document from one snapshot while a commit replaces its base between the read's queries", async () => {
		const key = randomUUID();
		// The read's transaction runs `afterBase` right after its base query, before it reads the revisions after it.
		let afterBase: (() => Promise<void>) | undefined;
		const base = poolDatabase(pool!);
		const intercepting: PostgresDatabase = {
			...base,
			transaction: (callback) =>
				base.transaction((transaction) =>
					callback({
						query: async <T extends object>(sql: string, params?: Parameters<PostgresExecutor["query"]>[1]) => {
							const rows = await transaction.query<T>(sql, params);
							if (afterBase && sql.includes("kind = 'base'")) {
								const run = afterBase;
								afterBase = undefined;
								await run();
							}
							return rows;
						},
					}),
				),
		};
		const storage = await PostgresStorage.open(intercepting, { storageKey: key });
		try {
			const id = await storage.mintId<DocumentId>();
			await commitWrites(
				storage,
				[
					{
						type: "document.create",
						record: { id, kind: "test.counter", scope: { kind: "session" } },
						content: { kind: "base", version: 1, value: { count: 0 } },
					},
				],
				context,
			);
			for (const count of [1, 2])
				await commitWrites(
					storage,
					[{ type: "document.change", id, content: { kind: "delta", version: 1, ops: [["s", ["count"], count]] } }],
					context,
				);
			// Another connection commits a new base (version 2) while the read is between its queries.
			const writer = await openStorage(key);
			afterBase = async () => {
				await commitWrites(
					writer,
					[{ type: "document.change", id, content: { kind: "base", version: 2, value: { count: 9 } } }],
					context,
				);
			};
			const read = await storage.document(id, "current", context);
			await writer.close(context);
			expect(read).toMatchObject({ version: 1, value: { count: 2 }, deltasSinceBase: 2 });
			expect(await storage.document(id, "current", context)).toMatchObject({ version: 2, value: { count: 9 } });
		} finally {
			await storage.close(context);
		}
	});
});
