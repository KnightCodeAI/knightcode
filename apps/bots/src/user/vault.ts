// The vault (spec section 21): API credentials, website logins and command variables. Values are sealed with the user's
// data key and the item's id as AAD; the API returns metadata only. Reading a value back is for server-side tool code
// (injecting a credential, filling a login), never for a client route.
import type { VaultItem } from "@knightcode/bots-protocol";
import { open, seal } from "../crypto/envelope.ts";

export type VaultInput = Omit<VaultItem, "id" | "createdAt" | "fields"> & { value: string };

/** What a revealed value may be used for; recorded so every reveal is accounted for. */
export type RevealPurpose = "inject" | "fill";

/** Limits: a credential is a short secret, not a file. */
export const VAULT_VALUE_MAX = 16_000;
export const VAULT_NAME_MAX = 100;
export const LOGIN_FIELDS_MAX = 8;
/** Variable names a shell or loader gives meaning to: setting one would change what the bot's commands run. */
const BLOCKED_ENV = /^(PATH|HOME|USER|SHELL|PWD|IFS|ENV|BASH_ENV|PS[1-4]|PROMPT_COMMAND|LD_.*|DYLD_.*|NODE_OPTIONS|PYTHONPATH|PYTHONSTARTUP|PERL5LIB|RUBYOPT|GIT_SSH.*|GIT_ASKPASS|SSH_.*|EDITOR|VISUAL|PAGER|TMPDIR|XDG_.*|DISPLAY|KNIGHTCODE_.*)$/i;

/** A login's field names: its JSON keys, or username and password for the older "user:password" form. */
export function loginFields(value: string): string[] {
	try {
		const parsed = JSON.parse(value) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
			return Object.entries(parsed as Record<string, unknown>).filter(([, field]) => typeof field === "string").map(([name]) => name);
	} catch {
		// Not JSON: the older single-line form.
	}
	return value.includes(":") ? ["username", "password"] : ["password"];
}

/** Checks an item before it is sealed; throws with a sentence the person can act on. */
export function validateVaultInput(input: VaultInput): void {
	const name = input.name.trim();
	if (!name || name.length > VAULT_NAME_MAX) throw new Error(`A name has 1 to ${VAULT_NAME_MAX} characters.`);
	if (!input.value) throw new Error("Enter a value.");
	if (input.value.length > VAULT_VALUE_MAX) throw new Error("That value is too long for the vault.");
	if (input.kind === "env") {
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error("A variable name has letters, digits and underscores, and does not start with a digit.");
		if (BLOCKED_ENV.test(name)) throw new Error(`${name} changes how commands run, so it cannot be set here.`);
	}
	if (input.kind === "login") {
		const fields = loginFields(input.value);
		if (fields.length === 0 || fields.length > LOGIN_FIELDS_MAX) throw new Error(`A login has 1 to ${LOGIN_FIELDS_MAX} fields.`);
		if (fields.some((field) => !/^[\w .-]{1,40}$/.test(field))) throw new Error("A field name has up to 40 letters, digits, spaces, dots or dashes.");
	}
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const aad = (id: string) => `vault:${id}`;

export function createVaultTable(sql: SqlStorage): void {
	sql.exec(`CREATE TABLE IF NOT EXISTS vault (
		id TEXT PRIMARY KEY,
		kind TEXT NOT NULL,
		name TEXT NOT NULL,
		origin TEXT,
		injection TEXT,
		header TEXT,
		sealed TEXT NOT NULL,
		created_at INTEGER NOT NULL
	)`);
	// Added later: a login's field names, kept beside the sealed value so listing never opens it.
	if (!sql.exec<{ name: string }>("PRAGMA table_info(vault)").toArray().some((column) => column.name === "fields")) sql.exec("ALTER TABLE vault ADD COLUMN fields TEXT");
	sql.exec(`CREATE TABLE IF NOT EXISTS vault_reveals (id TEXT NOT NULL, purpose TEXT NOT NULL, at INTEGER NOT NULL)`);
}

type Row = { id: string; kind: string; name: string; origin: string | null; injection: string | null; header: string | null; fields: string | null; created_at: number };
const COLUMNS = "id, kind, name, origin, injection, header, fields, created_at";

const toItem = (row: Row): VaultItem => ({
	id: row.id,
	kind: row.kind as VaultItem["kind"],
	name: row.name,
	...(row.origin ? { origin: row.origin } : {}),
	...(row.injection ? { injection: row.injection as NonNullable<VaultItem["injection"]> } : {}),
	...(row.header ? { header: row.header } : {}),
	...(row.kind === "login" ? { fields: row.fields ? (JSON.parse(row.fields) as string[]) : ["username", "password"] } : {}),
	createdAt: row.created_at,
});

export async function vaultPut(sql: SqlStorage, key: CryptoKey, input: VaultInput, localOrigins: string[] = []): Promise<VaultItem> {
	// HTTPS only; a development server's own local services (localOrigins) are the one exception.
	if (input.kind !== "env" && !/^https:\/\//.test(input.origin ?? "") && !localOrigins.includes(input.origin ?? ""))
		throw new Error("a credential needs an https origin");
	validateVaultInput(input);
	const id = `vault_${crypto.randomUUID()}`;
	const sealed = await seal(key, encoder.encode(input.value), aad(id));
	const createdAt = Date.now();
	sql.exec(
		"INSERT INTO vault (id, kind, name, origin, injection, header, fields, sealed, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
		id,
		input.kind,
		input.name.trim(),
		input.origin ?? null,
		input.kind === "api" ? (input.injection ?? "bearer") : null,
		input.kind === "api" && input.injection === "header" ? (input.header ?? null) : null,
		input.kind === "login" ? JSON.stringify(loginFields(input.value)) : null,
		sealed,
		createdAt,
	);
	return toItem(sql.exec<Row>(`SELECT ${COLUMNS} FROM vault WHERE id = ?`, id).one());
}

/** Every item's metadata, newest first. No value ever leaves through here. */
export function vaultList(sql: SqlStorage): VaultItem[] {
	return sql
		.exec<Row>(`SELECT ${COLUMNS} FROM vault ORDER BY created_at DESC`)
		.toArray()
		.map(toItem);
}

export function vaultDelete(sql: SqlStorage, id: string): void {
	sql.exec("DELETE FROM vault WHERE id = ?", id);
}

/** The value, for server-side tool code only; each reveal is recorded with its purpose. */
export async function vaultReveal(sql: SqlStorage, key: CryptoKey, id: string, purpose: RevealPurpose): Promise<string> {
	const row = sql.exec<{ sealed: string }>("SELECT sealed FROM vault WHERE id = ?", id).toArray()[0];
	if (!row) throw new Error("no such vault item");
	sql.exec("INSERT INTO vault_reveals (id, purpose, at) VALUES (?, ?, ?)", id, purpose, Date.now());
	return decoder.decode(await open(key, row.sealed, aad(id)));
}
