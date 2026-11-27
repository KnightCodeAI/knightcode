// The file store (spec section 8): attachments, bots' outputs and knowledge files, each body kept in object storage
// sealed with the account's data key and the file's id as AAD; the index is the `files` table. Copied from the
// Worker's user/files.ts and the file methods of UserObject; its edges changed from the object's SQLite and R2 to the
// account's Postgres scope and the ObjectStorage port. A body is uploaded outside any transaction, then indexed, so a
// slow upload never holds a database connection; an upload whose index row never lands leaves an object no file
// names, as the Worker's did, and account deletion removes it with the rest.
import type { FileKind, FileRef } from "@knightcode/bots-protocol";
import type { Database, ObjectStorage, Sql } from "@knightcode/bots-ports";
import { openBytes, sealBytes } from "../vault/envelope.ts";
import { accountDataKey } from "../vault/keys.ts";

export interface FileMeta {
	name: string;
	kind: FileKind;
	botId?: string;
	mime?: string;
}

/** What the file store runs on: the database, the object store and the key-encryption key. */
export interface FileStore {
	database: Database;
	storage: ObjectStorage;
	kek: CryptoKey;
}

const MIME: Record<string, string> = {
	md: "text/markdown",
	txt: "text/plain",
	csv: "text/csv",
	json: "application/json",
	pdf: "application/pdf",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
	xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	zip: "application/zip",
	html: "text/html",
	xml: "application/xml",
	yaml: "application/yaml",
	yml: "application/yaml",
};

const mimeOf = (name: string) => MIME[name.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream";
const aad = (id: string) => `file:${id}`;
const objectKey = (accountId: string, id: string) => `files/${accountId}/${id}`;

/** The object-storage folders that hold an account's data: its files and its computers' saves. */
/** Where an account's stored objects live: its files, its computers' saves, its MCP App panels. */
export const accountPrefixes = (accountId: string) => [
	`files/${accountId}/`,
	`computers/${accountId}/`,
	`panels/${accountId}/`,
];

type Row = {
	id: string;
	name: string;
	size: string | number;
	mime: string;
	kind: FileKind;
	bot_id: string | null;
	created_at: string | number;
	pinned: boolean;
};

const toRef = (row: Row): FileRef => ({
	id: row.id,
	name: row.name,
	size: Number(row.size),
	mime: row.mime,
	kind: row.kind,
	...(row.bot_id ? { botId: row.bot_id } : {}),
	createdAt: Number(row.created_at),
	...(row.pinned ? { pinned: true } : {}),
});

/** Seals and stores `body` as a new file of the account, and indexes it. */
export async function putFile(
	store: FileStore,
	accountId: string,
	meta: FileMeta,
	body: string | Uint8Array | ArrayBuffer,
): Promise<FileRef> {
	const bytes =
		typeof body === "string"
			? new TextEncoder().encode(body)
			: body instanceof Uint8Array
				? body
				: new Uint8Array(body);
	const id = `file_${crypto.randomUUID()}`;
	const key = await store.database.account(accountId, (sql) => accountDataKey(sql, store.kek, accountId));
	await store.storage.put(objectKey(accountId, id), await sealBytes(key, bytes, aad(id)));
	const row: Row = {
		id,
		name: meta.name,
		size: bytes.length,
		mime: meta.mime ?? mimeOf(meta.name),
		kind: meta.kind,
		bot_id: meta.botId ?? null,
		created_at: Date.now(),
		pinned: false,
	};
	await store.database.account(accountId, (sql) =>
		sql.query(
			"INSERT INTO files (id, account_id, name, size, mime, kind, bot_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
			[row.id, accountId, row.name, row.size, row.mime, row.kind, row.bot_id, row.created_at],
		),
	);
	return toRef(row);
}

/** The file's reference and contents, or undefined when the account has no such file. */
export async function getFile(
	store: FileStore,
	accountId: string,
	id: string,
): Promise<{ ref: FileRef; body: Uint8Array<ArrayBuffer> } | undefined> {
	const found = await store.database.account(accountId, async (sql) => {
		const ref = await fileRef(sql, id);
		return ref && { ref, key: await accountDataKey(sql, store.kek, accountId) };
	});
	if (!found) return undefined;
	const object = await store.storage.get(objectKey(accountId, id));
	if (!object) return undefined;
	return { ref: found.ref, body: await openBytes(found.key, await collect(object), aad(id)) };
}

/** The file's reference, or undefined when there is none. Runs in the account's scope. */
export async function fileRef(sql: Sql, id: string): Promise<FileRef | undefined> {
	const { rows } = await sql.query<Row>("SELECT * FROM files WHERE id = $1", [id]);
	return rows[0] && toRef(rows[0]);
}

/** Where the signed-in user downloads a file: bots-api serves it after checking the session. */
export function fileUrl(id: string): string {
	return `/api/files/${encodeURIComponent(id)}/content`;
}

/** The account's files, oldest first, optionally of one bot or one kind. Runs in the account's scope. */
export async function listFiles(sql: Sql, filter: { botId?: string; kind?: FileKind }): Promise<FileRef[]> {
	const where: string[] = [];
	const values: string[] = [];
	if (filter.botId) {
		values.push(filter.botId);
		where.push(`bot_id = $${values.length}`);
	}
	if (filter.kind) {
		values.push(filter.kind);
		where.push(`kind = $${values.length}`);
	}
	const clause = where.length ? ` WHERE ${where.join(" AND ")}` : "";
	const { rows } = await sql.query<Row>(`SELECT * FROM files${clause} ORDER BY created_at, id`, values);
	return rows.map(toRef);
}

/** Pins or unpins a file in its bot's Library; undefined when there is no such file. Runs in the account's scope. */
export async function pinFile(sql: Sql, id: string, pinned: boolean): Promise<FileRef | undefined> {
	await sql.query("UPDATE files SET pinned = $1 WHERE id = $2", [pinned, id]);
	return fileRef(sql, id);
}

/** Deletes the file's index row, then its body. */
export async function deleteFile(store: FileStore, accountId: string, id: string): Promise<void> {
	await store.database.account(accountId, (sql) => sql.query("DELETE FROM files WHERE id = $1", [id]));
	await store.storage.delete([objectKey(accountId, id)]);
}

/** Removes every stored object of the account (files and computer saves); the number removed. */
export async function deleteAccountObjects(storage: ObjectStorage, accountId: string): Promise<number> {
	let removed = 0;
	for (const prefix of accountPrefixes(accountId)) {
		const keys: string[] = [];
		for await (const key of storage.list(prefix)) keys.push(key);
		if (keys.length > 0) await storage.delete(keys);
		removed += keys.length;
	}
	return removed;
}

async function collect(source: AsyncIterable<Uint8Array>): Promise<Uint8Array<ArrayBuffer>> {
	const parts: Uint8Array[] = [];
	let length = 0;
	for await (const part of source) {
		parts.push(part);
		length += part.length;
	}
	const out = new Uint8Array(length);
	let at = 0;
	for (const part of parts) {
		out.set(part, at);
		at += part.length;
	}
	return out;
}
