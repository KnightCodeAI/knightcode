import type { Context } from "@knightcode/chord/context";
import type { JsonValue } from "@knightcode/chord/json";
import { apply, type Op } from "@knightcode/chord/delta";
import { StorageRequestError } from "../../errors.ts";
import { idFromNumber, seqFromNumber } from "../../ids.ts";
import type {
	CommitResult,
	ConversationId,
	ConversationQuery,
	ConversationRecord,
	Cursor,
	DocumentAddress,
	DocumentContent,
	DocumentCreate,
	DocumentId,
	DocumentPoint,
	DocumentQuery,
	DocumentRecord,
	EntryId,
	EntryQuery,
	EntryRecord,
	Id,
	JsonObject,
	Page,
	ScanOrder,
	Seq,
	Storage,
	StorageWrite,
	StoredDocument,
	SubmissionId,
	SubmissionQuery,
	SubmissionRecord,
	TaskId,
	TaskQuery,
	TaskRecord,
} from "../../types.ts";
import { nextCursor, type ScanStart, scanStart } from "../scan.ts";
import type { PostgresDatabase, PostgresExecutor, PostgresValue } from "./database.ts";

type StoredTask = TaskRecord<JsonValue, JsonValue, JsonValue>;
type TableName = "conversation" | "entry" | "task" | "submission" | "document";
type RecordIdRow = { readonly record_type: TableName };
type JsonRow = { readonly record: string };
type EntryJsonRow = { readonly record: string; readonly commit_seq: string | number };
type RevisionRow = {
	readonly seq: string | number;
	readonly kind: DocumentContent["kind"];
	readonly version: number;
	readonly content: string;
};
type IdRow = { readonly id: string | number };
type MetadataRow = { readonly next_id: string; readonly next_seq: string | number };
type DocumentAction = {
	create?: DocumentCreate;
	copy?: Extract<StorageWrite, { readonly type: "document.copy" }>["source"];
	content?: DocumentContent;
	retire: boolean;
};
type ScopeColumns = {
	readonly scopeKind: DocumentRecord["scope"]["kind"];
	readonly ownerId: number;
};

export type PostgresStorageOptions = {
	/**
	 * Which storage of the shared tables this one is: every row it reads and writes carries this key. Two storages
	 * with different keys never see each other's records. One process owns a key at a time (README); the host fences
	 * a second one, for example with a lease checked in every transaction.
	 */
	readonly storageKey: string;
};

const parseJson = <T>(value: string): T => JSON.parse(value) as T;
const encodeJson = (value: unknown): string => JSON.stringify(value) as string;
// Postgres text cannot hold lone UTF-16 surrogates or NUL; JSON encoding escapes both and keeps identities lossless.
const encodeIndexedString = (value: string): string => JSON.stringify(value);
// bigint columns come back from most drivers as strings.
const toNumber = (value: string | number): number => (typeof value === "number" ? value : Number(value));

const cursorId = <I extends Id<string>>(cursor: Cursor | undefined): I | undefined => {
	const after = cursor?.after;
	if (after === undefined) return undefined;
	if (typeof after !== "number" || !Number.isSafeInteger(after))
		throw new StorageRequestError("Invalid storage cursor");
	return idFromNumber<I>(after);
};

const page = <T extends { readonly id: Id<string> }>(
	values: readonly T[],
	limit: number,
	order: ScanOrder = "ascending",
): Page<T, Cursor> => {
	const items = values.slice(0, limit);
	if (values.length <= limit) return { items };
	return { items, next: nextCursor(items.at(-1)!.id, order) };
};

/** Positional parameters for one statement: `bind(value)` adds a value and returns its `$n` placeholder. */
class Params {
	readonly values: PostgresValue[] = [];

	bind(value: PostgresValue): string {
		this.values.push(value);
		return `$${this.values.length}`;
	}
}

/** The ID condition and the `ORDER BY` direction of a table scan. */
const scanSql = (start: ScanStart, params: Params): { readonly clause: string; readonly direction: string } =>
	start.order === "ascending"
		? { clause: `id > ${params.bind(start.after ?? -1)}`, direction: "ASC" }
		: { clause: `id < ${params.bind(start.after ?? Number.MAX_SAFE_INTEGER)}`, direction: "DESC" };

const scopeColumns = (scope: DocumentRecord["scope"]): ScopeColumns => {
	switch (scope.kind) {
		case "session":
			return { scopeKind: "session", ownerId: 0 };
		case "conversation":
			return { scopeKind: "conversation", ownerId: scope.conversationId };
		case "task":
			return { scopeKind: "task", ownerId: scope.taskId };
	}
};

const addressParts = (address: DocumentAddress | DocumentCreate | DocumentRecord) => {
	const scope = scopeColumns(address.scope);
	return {
		kind: encodeIndexedString(address.kind),
		...scope,
		family: address.key === undefined ? 0 : 1,
		keyValue: encodeIndexedString(address.key ?? ""),
	};
};

const addressKey = (address: DocumentAddress | DocumentCreate | DocumentRecord): string => {
	const parts = addressParts(address);
	return JSON.stringify([parts.kind, parts.scopeKind, parts.ownerId, parts.family, parts.keyValue]);
};

const isAliveAt = (record: DocumentRecord, at: DocumentPoint): boolean => {
	if (at === "current") return record.retiredAt === undefined;
	return record.createdAt <= at && (record.retiredAt === undefined || at < record.retiredAt);
};

const isCurrentOnly = (record: DocumentRecord): boolean =>
	record.scope.kind !== "conversation" || record.history === "latest";

const writeId = (write: StorageWrite): Id<string> | undefined => {
	switch (write.type) {
		case "conversation":
		case "entry":
		case "task":
		case "submission":
			return write.value.id;
		case "document.create":
		case "document.copy":
			return write.record.id;
		case "document.change":
		case "document.retire":
			return undefined;
	}
};

/** Whether a database call of the checks failed, whatever it threw or rejected with. */
type CheckCalls = { failed: boolean };

/** `executor`, setting `calls.failed` when one of its calls rejects: then a failing check is the database's. */
function watchCalls(executor: PostgresExecutor, calls: CheckCalls): PostgresExecutor {
	return {
		query: async (sql, params) => {
			try {
				return await executor.query(sql, params);
			} catch (error) {
				calls.failed = true;
				throw error;
			}
		},
	};
}

async function one<T extends object>(
	executor: PostgresExecutor,
	sql: string,
	params: readonly PostgresValue[],
): Promise<T | undefined> {
	return (await executor.query<T>(sql, params))[0];
}

/** Postgres implementation of the storage contract, over tables shared by many storages (`storageKey`). */
export class PostgresStorage implements Storage {
	private readonly db: PostgresDatabase;
	private readonly key: string;
	private nextId: number;
	private closed = false;
	private closing: Promise<void> | undefined;
	private admittedReads = 0;
	private readsDrained: (() => void) | undefined;

	private constructor(db: PostgresDatabase, key: string, nextId: number) {
		this.db = db;
		this.key = key;
		this.nextId = nextId;
	}

	/**
	 * Open the storage `options.storageKey` names, creating its metadata row on first use. The tables must exist
	 * (`POSTGRES_SCHEMA_VERSIONS`, applied by the host's migrations).
	 */
	static async open(db: PostgresDatabase, options: PostgresStorageOptions): Promise<PostgresStorage> {
		if (options.storageKey === "") throw new Error("PostgresStorage needs a storage key");
		try {
			const metadata = await db.transaction(async (transaction) => {
				await transaction.query(
					"INSERT INTO durable_metadata (storage_key, next_id, next_seq) VALUES ($1, '2', 1) ON CONFLICT (storage_key) DO NOTHING",
					[options.storageKey],
				);
				return one<MetadataRow>(transaction, "SELECT next_id, next_seq FROM durable_metadata WHERE storage_key = $1", [
					options.storageKey,
				]);
			});
			if (metadata === undefined) throw new Error("Durable Postgres metadata is missing");
			return new PostgresStorage(db, options.storageKey, Number(metadata.next_id));
		} catch (error) {
			try {
				await db.close();
			} catch {
				// Preserve the initialization failure.
			}
			throw error;
		}
	}

	/**
	 * Commit `batches` in one SQL transaction, each with its own seq. Each batch is checked before it writes anything,
	 * against the state the earlier ones left, and the first one refused ends the call: the transaction commits the
	 * ones before it. The metadata row is locked first, so two commits of one storage never interleave.
	 */
	async commit(
		batches: readonly (readonly StorageWrite[])[],
		receive: (index: number, seq: Seq) => void,
		_context: Context,
	): Promise<CommitResult> {
		this.assertOpen();
		const seqs: Seq[] = [];
		let refused: { readonly error: unknown } | undefined;
		let candidateNextId = this.nextId;
		await this.db.transaction(async (transaction) => {
			const metadata = await one<MetadataRow>(
				transaction,
				"SELECT next_id, next_seq FROM durable_metadata WHERE storage_key = $1 FOR UPDATE",
				[this.key],
			);
			if (metadata === undefined) throw new Error("Durable Postgres metadata is missing");
			let next = toNumber(metadata.next_seq);
			const calls: CheckCalls = { failed: false };
			const checked = watchCalls(transaction, calls);
			for (const writes of batches) {
				let documentActions: Map<DocumentId, DocumentAction>;
				// Only Durable's own checks refuse a batch, before it wrote anything: the ones before it stand. A failure of
				// the database rejects the call, and rolls back the batches before it with the transaction.
				calls.failed = false;
				try {
					documentActions = this.prepareDocumentActions(writes);
					await this.checkBatch(checked, writes, documentActions);
				} catch (error) {
					if (calls.failed) throw error;
					refused = { error };
					break;
				}
				const seq = seqFromNumber(next++);
				await this.applyBatch(transaction, writes, documentActions, seq);
				seqs.push(seq);
				candidateNextId = Math.max(candidateNextId, this.candidateNextId(writes));
			}
			if (seqs.length > 0) {
				await transaction.query("UPDATE durable_metadata SET next_id = $2, next_seq = $3 WHERE storage_key = $1", [
					this.key,
					String(Math.max(Number(metadata.next_id), candidateNextId)),
					next,
				]);
			}
		});
		this.nextId = Math.max(this.nextId, candidateNextId);
		// `COMMIT` returned: the stored batches are durable.
		for (const [index, seq] of seqs.entries()) receive(index, seq);
		return refused === undefined
			? { kind: "stored", stored: seqs.length }
			: { kind: "refused", stored: seqs.length, refused: refused.error };
	}

	/** Durable's own checks of one batch, copy resolution included, before it writes anything. */
	private async checkBatch(
		executor: PostgresExecutor,
		writes: readonly StorageWrite[],
		documentActions: Map<DocumentId, DocumentAction>,
	): Promise<void> {
		await this.checkGlobalIds(executor, writes);
		await this.checkDocumentActions(executor, documentActions);
		await this.resolveCopies(executor, documentActions);
	}

	private async applyBatch(
		executor: PostgresExecutor,
		writes: readonly StorageWrite[],
		documentActions: ReadonlyMap<DocumentId, DocumentAction>,
		seq: Seq,
	): Promise<void> {
		for (const write of writes) await this.applyTableWrite(executor, write, seq);
		await this.applyDocumentActions(executor, documentActions, seq);
	}

	async mintId<I extends Id<string>>(): Promise<I> {
		this.assertOpen();
		if (!Number.isSafeInteger(this.nextId)) throw new Error("ID space is exhausted");
		return idFromNumber<I>(this.nextId++);
	}

	async conversation(id: ConversationId, _context: Context): Promise<ConversationRecord | undefined> {
		this.assertOpen();
		return this.readConversation(this.db, id);
	}

	async scanConversations(
		query: ConversationQuery,
		limit: number,
		cursor: Cursor | undefined,
		_context: Context,
	): Promise<Page<ConversationRecord, Cursor>> {
		this.assertOpen();
		const start = scanStart(query.order, cursor, "ascending");
		const params = new Params();
		const clauses = [`storage_key = ${params.bind(this.key)}`];
		const scan = scanSql(start, params);
		clauses.push(scan.clause);
		if (query.ownerConversationId !== undefined)
			clauses.push(`owner_conversation_id = ${params.bind(query.ownerConversationId)}`);
		if (query.ownerTaskId !== undefined) clauses.push(`owner_task_id = ${params.bind(query.ownerTaskId)}`);
		const rows = await this.db.query<JsonRow>(
			`SELECT record FROM durable_conversations WHERE ${clauses.join(" AND ")} ORDER BY id ${scan.direction} LIMIT ${params.bind(limit + 1)}`,
			params.values,
		);
		return page(
			rows.map((row) => parseJson<ConversationRecord>(row.record)),
			limit,
			start.order,
		);
	}

	entry(id: EntryId, context: Context): Promise<{ readonly entry: EntryRecord; readonly commitSeq: Seq } | undefined>;
	entry(
		conversationId: ConversationId,
		id: EntryId,
		context: Context,
	): Promise<{ readonly entry: EntryRecord; readonly commitSeq: Seq } | undefined>;
	entry(
		idOrConversationId: EntryId | ConversationId,
		idOrContext: EntryId | Context,
		context?: Context,
	): Promise<{ readonly entry: EntryRecord; readonly commitSeq: Seq } | undefined> {
		return this.admitRead(() => this.readEntry(idOrConversationId, idOrContext, context));
	}

	findLatestHeadMarker(
		conversationId: ConversationId,
		atOrBeforeEntryId: EntryId | undefined,
		_context: Context,
	): Promise<(EntryRecord & { readonly head: EntryId }) | undefined> {
		return this.admitRead(() => this.readLatestHeadMarker(conversationId, atOrBeforeEntryId));
	}

	scanEntries(
		query: EntryQuery,
		limit: number,
		cursor: Cursor | undefined,
		_context: Context,
	): Promise<Page<EntryRecord, Cursor>> {
		return this.admitRead(() => this.readEntries(query, limit, cursor));
	}

	private async readEntry(
		idOrConversationId: EntryId | ConversationId,
		idOrContext: EntryId | Context,
		context?: Context,
	): Promise<{ readonly entry: EntryRecord; readonly commitSeq: Seq } | undefined> {
		const id =
			context === undefined
				? idFromNumber<EntryId>(idOrConversationId)
				: typeof idOrContext === "number"
					? idFromNumber<EntryId>(idOrContext)
					: undefined;
		if (id === undefined) throw new StorageRequestError("Storage.entry() requires an entry ID");
		let conversation: ConversationRecord | undefined;
		if (context !== undefined) {
			const conversationId = idFromNumber<ConversationId>(idOrConversationId);
			conversation = await this.readConversation(this.db, conversationId);
			if (conversation === undefined) throw new StorageRequestError(`Unknown conversation: ${conversationId}`);
		}
		const row = await one<EntryJsonRow>(
			this.db,
			"SELECT record, commit_seq FROM durable_entries WHERE storage_key = $1 AND id = $2",
			[this.key, id],
		);
		if (row === undefined) return undefined;
		const entry = parseJson<EntryRecord>(row.record);
		if (conversation !== undefined) {
			let upperEntryId = Number.POSITIVE_INFINITY;
			while (conversation.id !== entry.conversationId) {
				if (conversation.parent === undefined) return undefined;
				upperEntryId = Math.min(upperEntryId, conversation.parent.at);
				conversation = (await this.readConversation(this.db, conversation.parent.conversationId))!;
			}
			if (entry.id > upperEntryId) return undefined;
		}
		return { entry, commitSeq: seqFromNumber(toNumber(row.commit_seq)) };
	}

	private async readLatestHeadMarker(
		conversationId: ConversationId,
		atOrBeforeEntryId: EntryId | undefined,
	): Promise<(EntryRecord & { readonly head: EntryId }) | undefined> {
		let conversation = await this.readConversation(this.db, conversationId);
		if (conversation === undefined) throw new StorageRequestError(`Unknown conversation: ${conversationId}`);
		let upper: number | undefined = atOrBeforeEntryId;
		while (true) {
			const row =
				upper === undefined
					? await one<JsonRow>(
							this.db,
							"SELECT record FROM durable_entries WHERE storage_key = $1 AND conversation_id = $2 AND head IS NOT NULL ORDER BY id DESC LIMIT 1",
							[this.key, conversation.id],
						)
					: await one<JsonRow>(
							this.db,
							"SELECT record FROM durable_entries WHERE storage_key = $1 AND conversation_id = $2 AND head IS NOT NULL AND id <= $3 ORDER BY id DESC LIMIT 1",
							[this.key, conversation.id, upper],
						);
			if (row !== undefined) return parseJson<EntryRecord & { readonly head: EntryId }>(row.record);
			if (conversation.parent === undefined) return undefined;
			upper = upper === undefined ? conversation.parent.at : Math.min(upper, conversation.parent.at);
			conversation = (await this.readConversation(this.db, conversation.parent.conversationId))!;
		}
	}

	private async readEntries(
		query: EntryQuery,
		limit: number,
		cursor: Cursor | undefined,
	): Promise<Page<EntryRecord, Cursor>> {
		const { order, after } = scanStart(query.order, cursor, "descending");
		if (order === "ascending") return this.readEntriesAscending(query, limit, after);
		let conversation = await this.readConversation(this.db, query.conversationId);
		if (conversation === undefined) throw new StorageRequestError(`Unknown conversation: ${query.conversationId}`);
		let upper: number | undefined = query.maxEntryId;
		if (after !== undefined) upper = Math.min(upper ?? Number.MAX_SAFE_INTEGER, after - 1);
		const values: EntryRecord[] = [];
		while (true) {
			const params = new Params();
			const clauses = [`storage_key = ${params.bind(this.key)}`, `conversation_id = ${params.bind(conversation.id)}`];
			if (query.minEntryId !== undefined) clauses.push(`id >= ${params.bind(query.minEntryId)}`);
			if (upper !== undefined) clauses.push(`id <= ${params.bind(upper)}`);
			const rows = await this.db.query<JsonRow>(
				`SELECT record FROM durable_entries WHERE ${clauses.join(" AND ")} ORDER BY id DESC LIMIT ${params.bind(limit + 1 - values.length)}`,
				params.values,
			);
			values.push(...rows.map((row) => parseJson<EntryRecord>(row.record)));
			if (values.length > limit || conversation.parent === undefined) break;
			upper = upper === undefined ? conversation.parent.at : Math.min(upper, conversation.parent.at);
			if (query.minEntryId !== undefined && upper < query.minEntryId) break;
			conversation = (await this.readConversation(this.db, conversation.parent.conversationId))!;
		}
		return page(values, limit, "descending");
	}

	/** Oldest first: the fork chain's segments from the root conversation forward, each up to its fork point. */
	private async readEntriesAscending(
		query: EntryQuery,
		limit: number,
		after: number | undefined,
	): Promise<Page<EntryRecord, Cursor>> {
		const segments: { readonly conversationId: ConversationId; readonly upper: number | undefined }[] = [];
		let conversation = await this.readConversation(this.db, query.conversationId);
		if (conversation === undefined) throw new StorageRequestError(`Unknown conversation: ${query.conversationId}`);
		let upper: number | undefined = query.maxEntryId;
		while (true) {
			segments.push({ conversationId: conversation.id, upper });
			if (conversation.parent === undefined) break;
			upper = upper === undefined ? conversation.parent.at : Math.min(upper, conversation.parent.at);
			if (query.minEntryId !== undefined && upper < query.minEntryId) break;
			conversation = (await this.readConversation(this.db, conversation.parent.conversationId))!;
		}
		let lower: number | undefined = query.minEntryId;
		if (after !== undefined) lower = Math.max(lower ?? after + 1, after + 1);
		const values: EntryRecord[] = [];
		for (const segment of segments.reverse()) {
			const params = new Params();
			const clauses = [
				`storage_key = ${params.bind(this.key)}`,
				`conversation_id = ${params.bind(segment.conversationId)}`,
			];
			if (lower !== undefined) clauses.push(`id >= ${params.bind(lower)}`);
			if (segment.upper !== undefined) clauses.push(`id <= ${params.bind(segment.upper)}`);
			const rows = await this.db.query<JsonRow>(
				`SELECT record FROM durable_entries WHERE ${clauses.join(" AND ")} ORDER BY id ASC LIMIT ${params.bind(limit + 1 - values.length)}`,
				params.values,
			);
			values.push(...rows.map((row) => parseJson<EntryRecord>(row.record)));
			if (values.length > limit) break;
		}
		return page(values, limit, "ascending");
	}

	async task(id: TaskId, _context: Context): Promise<StoredTask | undefined> {
		this.assertOpen();
		const row = await one<JsonRow>(this.db, "SELECT record FROM durable_tasks WHERE storage_key = $1 AND id = $2", [
			this.key,
			id,
		]);
		return row === undefined ? undefined : parseJson<StoredTask>(row.record);
	}

	async scanTasks(
		query: TaskQuery,
		limit: number,
		cursor: Cursor | undefined,
		_context: Context,
	): Promise<Page<StoredTask, Cursor>> {
		this.assertOpen();
		const start = scanStart(query.order, cursor, "ascending");
		const params = new Params();
		const clauses = [`storage_key = ${params.bind(this.key)}`];
		const scan = scanSql(start, params);
		clauses.push(scan.clause);
		if (query.conversationId !== undefined) clauses.push(`conversation_id = ${params.bind(query.conversationId)}`);
		if (query.kind !== undefined) clauses.push(`kind = ${params.bind(encodeIndexedString(query.kind))}`);
		if (query.status !== undefined) clauses.push(`status = ${params.bind(query.status)}`);
		if (query.abortRequested !== undefined) clauses.push(`abort_requested = ${params.bind(query.abortRequested)}`);
		if (query.background !== undefined) clauses.push(`background = ${params.bind(query.background)}`);
		const rows = await this.db.query<JsonRow>(
			`SELECT record FROM durable_tasks WHERE ${clauses.join(" AND ")} ORDER BY id ${scan.direction} LIMIT ${params.bind(limit + 1)}`,
			params.values,
		);
		return page(
			rows.map((row) => parseJson<StoredTask>(row.record)),
			limit,
			start.order,
		);
	}

	async submission(id: SubmissionId, _context: Context): Promise<SubmissionRecord | undefined> {
		this.assertOpen();
		const row = await one<JsonRow>(
			this.db,
			"SELECT record FROM durable_submissions WHERE storage_key = $1 AND id = $2",
			[this.key, id],
		);
		return row === undefined ? undefined : parseJson<SubmissionRecord>(row.record);
	}

	async scanSubmissions(
		query: SubmissionQuery,
		limit: number,
		cursor: Cursor | undefined,
		_context: Context,
	): Promise<Page<SubmissionRecord, Cursor>> {
		this.assertOpen();
		const start = scanStart(query.order, cursor, "ascending");
		const params = new Params();
		const clauses = [`storage_key = ${params.bind(this.key)}`];
		const scan = scanSql(start, params);
		clauses.push(scan.clause);
		if (query.conversationId !== undefined) clauses.push(`conversation_id = ${params.bind(query.conversationId)}`);
		if (query.status !== undefined) clauses.push(`status = ${params.bind(query.status)}`);
		const rows = await this.db.query<JsonRow>(
			`SELECT record FROM durable_submissions WHERE ${clauses.join(" AND ")} ORDER BY id ${scan.direction} LIMIT ${params.bind(limit + 1)}`,
			params.values,
		);
		return page(
			rows.map((row) => parseJson<SubmissionRecord>(row.record)),
			limit,
			start.order,
		);
	}

	async submissionByRequest(
		conversationId: ConversationId,
		requestId: string,
		_context: Context,
	): Promise<SubmissionRecord | undefined> {
		this.assertOpen();
		const row = await one<JsonRow>(
			this.db,
			"SELECT record FROM durable_submissions WHERE storage_key = $1 AND conversation_id = $2 AND request_id = $3",
			[this.key, conversationId, encodeIndexedString(requestId)],
		);
		return row === undefined ? undefined : parseJson<SubmissionRecord>(row.record);
	}

	async findDocument(
		address: DocumentAddress,
		at: DocumentPoint,
		_context: Context,
	): Promise<DocumentRecord | undefined> {
		this.assertOpen();
		const parts = addressParts(address);
		const params = new Params();
		const where = [
			`storage_key = ${params.bind(this.key)}`,
			`kind = ${params.bind(parts.kind)}`,
			`scope_kind = ${params.bind(parts.scopeKind)}`,
			`owner_id = ${params.bind(parts.ownerId)}`,
			`family = ${params.bind(parts.family)}`,
			`key_value = ${params.bind(parts.keyValue)}`,
		];
		if (at === "current") where.push("retired_at IS NULL");
		else {
			const point = params.bind(at);
			where.push(`created_at <= ${point}`, `(retired_at IS NULL OR retired_at > ${point})`);
		}
		const row = await one<JsonRow>(
			this.db,
			`SELECT record FROM durable_documents WHERE ${where.join(" AND ")} ORDER BY created_at DESC LIMIT 1`,
			params.values,
		);
		return row === undefined ? undefined : parseJson<DocumentRecord>(row.record);
	}

	async document(id: DocumentId, at: DocumentPoint, _context: Context): Promise<StoredDocument | undefined> {
		this.assertOpen();
		// The record and revision queries must observe one committed state: under Read Committed each statement sees the
		// commits made before it, so a commit between them could replace the base. Repeatable Read gives the whole read one
		// snapshot; it must be the transaction's first statement.
		return this.db.transaction(async (transaction) => {
			await transaction.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
			return this.materializeDocument(transaction, id, at);
		});
	}

	async scanDocuments(
		query: DocumentQuery,
		limit: number,
		cursor: Cursor | undefined,
		_context: Context,
	): Promise<Page<DocumentRecord, Cursor>> {
		this.assertOpen();
		const scope = scopeColumns(query.scope);
		const params = new Params();
		const clauses = [
			`storage_key = ${params.bind(this.key)}`,
			`scope_kind = ${params.bind(scope.scopeKind)}`,
			`owner_id = ${params.bind(scope.ownerId)}`,
			`id > ${params.bind(cursorId(cursor) ?? -1)}`,
		];
		if (query.kind !== undefined) clauses.push(`kind = ${params.bind(encodeIndexedString(query.kind))}`);
		if (query.at === "current") clauses.push("retired_at IS NULL");
		else {
			const point = params.bind(query.at);
			clauses.push(`created_at <= ${point}`, `(retired_at IS NULL OR retired_at > ${point})`);
		}
		const rows = await this.db.query<JsonRow>(
			`SELECT record FROM durable_documents WHERE ${clauses.join(" AND ")} ORDER BY id LIMIT ${params.bind(limit + 1)}`,
			params.values,
		);
		return page(
			rows.map((row) => parseJson<DocumentRecord>(row.record)),
			limit,
		);
	}

	close(_context: Context): Promise<void> {
		if (this.closing === undefined) {
			this.closed = true;
			this.closing = this.closeDatabase();
		}
		return this.closing;
	}

	private async closeDatabase(): Promise<void> {
		if (this.admittedReads > 0) {
			await new Promise<void>((resolve) => {
				this.readsDrained = resolve;
			});
		}
		await this.db.close();
	}

	/** Run a read that issues several queries. Close waits for admitted reads, so their queries never reach a closed database. */
	private async admitRead<T>(read: () => Promise<T>): Promise<T> {
		this.assertOpen();
		this.admittedReads++;
		try {
			return await read();
		} finally {
			if (--this.admittedReads === 0) this.readsDrained?.();
		}
	}

	private async readConversation(
		executor: PostgresExecutor,
		id: ConversationId,
	): Promise<ConversationRecord | undefined> {
		const row = await one<JsonRow>(
			executor,
			"SELECT record FROM durable_conversations WHERE storage_key = $1 AND id = $2",
			[this.key, id],
		);
		return row === undefined ? undefined : parseJson<ConversationRecord>(row.record);
	}

	private async materializeDocument(
		executor: PostgresExecutor,
		id: DocumentId,
		at: DocumentPoint,
	): Promise<StoredDocument | undefined> {
		const row = await one<JsonRow>(
			executor,
			"SELECT record FROM durable_documents WHERE storage_key = $1 AND id = $2",
			[this.key, id],
		);
		if (row === undefined) return undefined;
		const record = parseJson<DocumentRecord>(row.record);
		if (at !== "current" && isCurrentOnly(record)) {
			throw new StorageRequestError(`Document ${id} does not retain historical content`);
		}
		if (!isAliveAt(record, at)) return undefined;
		const upper = at === "current" ? Number.MAX_SAFE_INTEGER : at;
		const base = await one<RevisionRow>(
			executor,
			`SELECT seq, kind, version, content FROM durable_document_revisions
				WHERE storage_key = $1 AND document_id = $2 AND kind = 'base' AND seq <= $3 ORDER BY seq DESC LIMIT 1`,
			[this.key, id, upper],
		);
		if (base === undefined) throw new Error(`Document ${id} is missing a required base`);
		let value = parseJson<JsonObject>(base.content);
		const tail = await executor.query<RevisionRow>(
			`SELECT seq, kind, version, content FROM durable_document_revisions
				WHERE storage_key = $1 AND document_id = $2 AND seq > $3 AND seq <= $4 ORDER BY seq`,
			[this.key, id, toNumber(base.seq), upper],
		);
		for (const revision of tail) {
			if (revision.kind !== "delta" || revision.version !== base.version) {
				throw new Error(`Document ${id} crosses a stored version boundary without a base`);
			}
			value = apply(value, parseJson<readonly Op[]>(revision.content)) as JsonObject;
		}
		return { record, version: base.version, value, deltasSinceBase: tail.length };
	}

	private candidateNextId(writes: readonly StorageWrite[]): number {
		let nextId = this.nextId;
		for (const write of writes) {
			const id = writeId(write);
			if (id !== undefined) nextId = Math.max(nextId, id + 1);
		}
		return nextId;
	}

	private async checkGlobalIds(executor: PostgresExecutor, writes: readonly StorageWrite[]): Promise<void> {
		const claimed = new Map<Id<string>, TableName>();
		for (const write of writes) {
			if (write.type === "document.change" || write.type === "document.retire") continue;
			const document = write.type === "document.create" || write.type === "document.copy";
			const table: TableName = document ? "document" : write.type;
			const id = document ? write.record.id : write.value.id;
			const existing = (
				await one<RecordIdRow>(
					executor,
					"SELECT record_type FROM durable_record_ids WHERE storage_key = $1 AND id = $2",
					[this.key, id],
				)
			)?.record_type;
			const earlier = claimed.get(id);
			if (table === "conversation" || table === "entry" || table === "document") {
				if (existing !== undefined) throw new Error(`ID ${id} already belongs to ${existing}`);
				if (earlier !== undefined) throw new Error(`ID ${id} is written more than once`);
			} else {
				if (existing !== undefined && existing !== table) throw new Error(`ID ${id} already belongs to ${existing}`);
				if (earlier !== undefined && earlier !== table) throw new Error(`ID ${id} is written as two record types`);
			}
			claimed.set(id, table);
		}
	}

	private prepareDocumentActions(writes: readonly StorageWrite[]): Map<DocumentId, DocumentAction> {
		const actions = new Map<DocumentId, DocumentAction>();
		for (const write of writes) {
			if (
				write.type !== "document.create" &&
				write.type !== "document.copy" &&
				write.type !== "document.change" &&
				write.type !== "document.retire"
			) {
				continue;
			}
			const id = write.type === "document.create" || write.type === "document.copy" ? write.record.id : write.id;
			let action = actions.get(id);
			if (action === undefined) {
				action = { retire: false };
				actions.set(id, action);
			}
			switch (write.type) {
				case "document.create":
					if (action.create !== undefined || action.content !== undefined || action.copy !== undefined) {
						throw new Error(`Document ${id} has more than one content command`);
					}
					action.create = write.record;
					action.content = write.content;
					break;
				case "document.copy":
					if (action.create !== undefined || action.content !== undefined || action.copy !== undefined) {
						throw new Error(`Document ${id} has more than one content command`);
					}
					action.create = write.record;
					action.copy = write.source;
					break;
				case "document.change":
					if (action.content !== undefined || action.copy !== undefined) {
						throw new Error(`Document ${id} has more than one content command`);
					}
					action.content = write.content;
					break;
				case "document.retire":
					if (action.retire) throw new Error(`Document ${id} is retired more than once`);
					action.retire = true;
					break;
			}
		}
		return actions;
	}

	private async checkDocumentActions(
		executor: PostgresExecutor,
		actions: ReadonlyMap<DocumentId, DocumentAction>,
	): Promise<void> {
		const liveCounts = new Map<string, number>();
		for (const [id, action] of actions) {
			if (action.copy !== undefined && actions.has(action.copy.id)) {
				throw new Error(`Document copy ${id} source is changed in the copy batch`);
			}
			const row = await one<JsonRow>(
				executor,
				"SELECT record FROM durable_documents WHERE storage_key = $1 AND id = $2",
				[this.key, id],
			);
			const existing = row === undefined ? undefined : parseJson<DocumentRecord>(row.record);
			if (action.create === undefined && existing === undefined) throw new Error(`Unknown document: ${id}`);
			if (action.create !== undefined && existing !== undefined) throw new Error(`Document ${id} already exists`);
			if (existing?.retiredAt !== undefined) throw new Error(`Document ${id} is retired`);
			if (action.content?.kind === "delta") {
				const previous = await one<{ readonly version: number }>(
					executor,
					"SELECT version FROM durable_document_revisions WHERE storage_key = $1 AND document_id = $2 ORDER BY seq DESC LIMIT 1",
					[this.key, id],
				);
				if (previous === undefined) throw new Error(`Document ${id} delta has no base`);
				if (previous.version !== action.content.version) {
					throw new Error(`Document ${id} version transition requires a base`);
				}
			}
			const record = action.create ?? existing!;
			const key = addressKey(record);
			let live = liveCounts.get(key);
			if (live === undefined) live = (await this.currentDocumentId(executor, record)) === undefined ? 0 : 1;
			if (action.retire && existing !== undefined) live--;
			if (action.create !== undefined && !action.retire) live++;
			liveCounts.set(key, live);
		}
		for (const live of liveCounts.values()) {
			if (live > 1) throw new Error("Document address already has a current incarnation");
		}
	}

	private async currentDocumentId(
		executor: PostgresExecutor,
		address: DocumentAddress | DocumentCreate | DocumentRecord,
	): Promise<DocumentId | undefined> {
		const parts = addressParts(address);
		const id = (
			await one<IdRow>(
				executor,
				`SELECT id FROM durable_documents
				WHERE storage_key = $1 AND kind = $2 AND scope_kind = $3 AND owner_id = $4 AND family = $5 AND key_value = $6
				AND retired_at IS NULL LIMIT 1`,
				[this.key, parts.kind, parts.scopeKind, parts.ownerId, parts.family, parts.keyValue],
			)
		)?.id;
		return id === undefined ? undefined : idFromNumber<DocumentId>(toNumber(id));
	}

	private async applyTableWrite(executor: PostgresExecutor, write: StorageWrite, seq: Seq): Promise<void> {
		switch (write.type) {
			case "conversation":
				await this.claimId(executor, write.value.id, "conversation");
				await executor.query(
					"INSERT INTO durable_conversations (storage_key, id, owner_conversation_id, owner_task_id, record) VALUES ($1, $2, $3, $4, $5)",
					[
						this.key,
						write.value.id,
						write.value.owner?.conversationId ?? null,
						write.value.owner?.taskId ?? null,
						encodeJson(write.value),
					],
				);
				break;
			case "entry":
				await this.claimId(executor, write.value.id, "entry");
				await executor.query(
					"INSERT INTO durable_entries (storage_key, id, conversation_id, head, commit_seq, record) VALUES ($1, $2, $3, $4, $5, $6)",
					[
						this.key,
						write.value.id,
						write.value.conversationId,
						write.value.head ?? null,
						seq,
						encodeJson(write.value),
					],
				);
				break;
			case "task":
				await this.claimId(executor, write.value.id, "task");
				await executor.query(
					`INSERT INTO durable_tasks (storage_key, id, conversation_id, kind, status, abort_requested, background, record)
						VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
						ON CONFLICT (storage_key, id) DO UPDATE SET conversation_id = excluded.conversation_id, kind = excluded.kind,
						status = excluded.status, abort_requested = excluded.abort_requested,
						background = excluded.background, record = excluded.record`,
					[
						this.key,
						write.value.id,
						write.value.conversationId,
						encodeIndexedString(write.value.kind),
						write.value.state.status,
						write.value.abortRequested,
						write.value.background,
						encodeJson(write.value),
					],
				);
				break;
			case "submission":
				await this.claimId(executor, write.value.id, "submission");
				await executor.query(
					`INSERT INTO durable_submissions (storage_key, id, conversation_id, request_id, status, record) VALUES ($1, $2, $3, $4, $5, $6)
						ON CONFLICT (storage_key, id) DO UPDATE SET conversation_id = excluded.conversation_id,
						request_id = excluded.request_id, status = excluded.status, record = excluded.record`,
					[
						this.key,
						write.value.id,
						write.value.conversationId,
						write.value.requestId === undefined ? null : encodeIndexedString(write.value.requestId),
						write.value.status,
						encodeJson(write.value),
					],
				);
				break;
			case "document.create":
			case "document.copy":
			case "document.change":
			case "document.retire":
				break;
		}
	}

	private async claimId(executor: PostgresExecutor, id: Id<string>, table: TableName): Promise<void> {
		await executor.query(
			"INSERT INTO durable_record_ids (storage_key, id, record_type) VALUES ($1, $2, $3) ON CONFLICT (storage_key, id) DO NOTHING",
			[this.key, id, table],
		);
	}

	/** Resolve each copy to a base of its source's state before this batch, which may not change the source. */
	private async resolveCopies(executor: PostgresExecutor, actions: Map<DocumentId, DocumentAction>): Promise<void> {
		for (const [id, action] of actions) {
			if (action.copy === undefined) continue;
			try {
				const stored = await this.materializeDocument(executor, action.copy.id, action.copy.at);
				if (stored === undefined) throw new Error(`Fork source document ${action.copy.id} cannot be read`);
				const create = action.create!;
				if (
					stored.record.scope.kind !== "conversation" ||
					create.scope.kind !== "conversation" ||
					stored.record.kind !== create.kind ||
					stored.record.key !== create.key ||
					stored.record.history !== create.history ||
					stored.record.fork !== create.fork
				) {
					throw new Error(`Fork source document ${action.copy.id} does not match the copied record`);
				}
				action.content = { kind: "base", version: stored.version, value: stored.value };
			} catch (error) {
				throw new Error(`Document copy ${id} was rejected`, { cause: error });
			}
		}
	}

	private async applyDocumentActions(
		executor: PostgresExecutor,
		actions: ReadonlyMap<DocumentId, DocumentAction>,
		seq: Seq,
	): Promise<void> {
		for (const [id, action] of actions) {
			// Copies are resolved to their content by `resolveCopies()`.
			const content = action.content;
			let record: DocumentRecord;
			if (action.create !== undefined) {
				record = {
					...action.create,
					createdAt: seq,
					...(action.retire ? { retiredAt: seq } : {}),
				};
				const parts = addressParts(record);
				await this.claimId(executor, id, "document");
				await executor.query(
					`INSERT INTO durable_documents
						(storage_key, id, kind, family, key_value, scope_kind, owner_id, created_at, retired_at, record)
						VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
					[
						this.key,
						id,
						parts.kind,
						parts.family,
						parts.keyValue,
						parts.scopeKind,
						parts.ownerId,
						seq,
						action.retire ? seq : null,
						encodeJson(record),
					],
				);
			} else {
				const row = (await one<JsonRow>(
					executor,
					"SELECT record FROM durable_documents WHERE storage_key = $1 AND id = $2",
					[this.key, id],
				))!;
				record = parseJson<DocumentRecord>(row.record);
			}

			if (content !== undefined) {
				if (content.kind === "base" && isCurrentOnly(record)) {
					await executor.query("DELETE FROM durable_document_revisions WHERE storage_key = $1 AND document_id = $2", [
						this.key,
						id,
					]);
				}
				const encodedContent = content.kind === "base" ? encodeJson(content.value) : encodeJson(content.ops);
				await executor.query(
					"INSERT INTO durable_document_revisions (storage_key, document_id, seq, kind, version, content) VALUES ($1, $2, $3, $4, $5, $6)",
					[this.key, id, seq, content.kind, content.version, encodedContent],
				);
			}

			if (action.retire) {
				if (action.create === undefined) {
					record = { ...record, retiredAt: seq };
					await executor.query(
						"UPDATE durable_documents SET retired_at = $3, record = $4 WHERE storage_key = $1 AND id = $2",
						[this.key, id, seq, encodeJson(record)],
					);
				}
				if (isCurrentOnly(record)) {
					await executor.query("DELETE FROM durable_document_revisions WHERE storage_key = $1 AND document_id = $2", [
						this.key,
						id,
					]);
				}
			}
		}
	}

	private assertOpen(): void {
		if (this.closed) throw new Error("PostgresStorage is closed");
	}
}
