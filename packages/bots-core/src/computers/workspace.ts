// A computer's saved workspaces (spec sections 7 and 21): each save generation sealed with the account's data key as
// 64 KiB segments and a manifest under `computers/<account>/`, a bot's own computer under its own folder and storage
// id, so its archive never opens as the shared computer's or another bot's. The manifest goes last: a generation
// without one never finished and is never read. Copied from the Worker's user object (saveWorkspace, openWorkspace,
// workspacePrefix); its edges changed to `ObjectStorage` and the account's data key read in its scope.
import type { Database, ObjectStorage } from "@knightcode/bots-ports";
import { type ArchiveManifest, openArchive, sealArchive } from "../vault/archive.ts";
import { accountDataKey } from "../vault/keys.ts";

/** What workspace saves are stored with. */
export interface WorkspaceStore {
	database: Database;
	storage: ObjectStorage;
	kek: CryptoKey;
}

const prefixOf = (accountId: string, generation: number, botId?: string) =>
	`computers/${accountId}/${botId ? `bots/${encodeURIComponent(botId)}/` : ""}${String(generation).padStart(8, "0")}/`;

const storageIdOf = (accountId: string, botId?: string) => `workspace:${accountId}${botId ? `:${botId}` : ""}`;

const keyOf = (store: WorkspaceStore, accountId: string) =>
	store.database.account(accountId, (sql) => accountDataKey(sql, store.kek, accountId));

/** Seals and stores `source` as generation `generation`; resolves with its manifest once complete. */
export async function saveWorkspace(
	store: WorkspaceStore,
	accountId: string,
	generation: number,
	source: AsyncIterable<Uint8Array>,
	botId?: string,
): Promise<ArchiveManifest> {
	const prefix = prefixOf(accountId, generation, botId);
	if (await store.storage.has(`${prefix}manifest`))
		throw new Error(`workspace generation ${generation} already exists`);
	const sealed = sealArchive(await keyOf(store, accountId), source, {
		storageId: storageIdOf(accountId, botId),
		generation,
	});
	let index = 0;
	for await (const segment of sealed.segments)
		await store.storage.put(`${prefix}${String(index++).padStart(8, "0")}`, segment);
	const manifest = await sealed.manifest;
	await store.storage.put(`${prefix}manifest`, new TextEncoder().encode(JSON.stringify(manifest)));
	return manifest;
}

/** The plaintext of a stored generation; it fails on any missing, reordered or altered segment. */
export async function* openWorkspace(
	store: WorkspaceStore,
	accountId: string,
	generation: number,
	botId?: string,
): AsyncIterable<Uint8Array> {
	const prefix = prefixOf(accountId, generation, botId);
	const stored = await store.storage.get(`${prefix}manifest`);
	if (!stored) throw new Error(`no workspace generation ${generation}`);
	const manifest = JSON.parse(new TextDecoder().decode(await collect(stored))) as ArchiveManifest;
	const storage = store.storage;
	async function* segments(): AsyncIterable<Uint8Array> {
		for (let index = 0; ; index++) {
			const object = await storage.get(`${prefix}${String(index).padStart(8, "0")}`);
			if (!object) return;
			yield await collect(object);
		}
	}
	yield* openArchive(await keyOf(store, accountId), segments(), manifest);
}

async function collect(chunks: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
	const parts: Uint8Array[] = [];
	for await (const part of chunks) parts.push(part);
	const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
}
