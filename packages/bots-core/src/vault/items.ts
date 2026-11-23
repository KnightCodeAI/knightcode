// The vault (spec section 21): API credentials, website logins and command variables. Values are sealed with the
// account's data key and the item's id as AAD; the API returns metadata only. Reading a value back is for server-side
// tool code (injecting a credential, filling a login), never for a client route. Each change and each use is a line
// in the security log. Copied from the Worker's user/vault.ts and UserObject's vault methods; its edges changed from
// the user object's SQLite to the account's Postgres scope.
import type { VaultItem } from "@knightcode/bots-protocol";
import type { Sql } from "@knightcode/bots-ports";
import { recordSecurityEvent } from "../account/audit.ts";
import { open, seal } from "./envelope.ts";
import { accountDataKey } from "./keys.ts";

export type VaultInput = Omit<VaultItem, "id" | "createdAt" | "fields"> & { value: string };

/** What a revealed value may be used for; recorded so every reveal is accounted for. */
export type RevealPurpose = "inject" | "fill";

/** A vault item the person must fix (a blocked variable name, too many fields): the message says how. */
export class VaultInputError extends Error {
	override readonly name = "VaultInputError";
}

/** Limits: a credential is a short secret, not a file. */
export const VAULT_VALUE_MAX = 16_000;
export const VAULT_NAME_MAX = 100;
export const LOGIN_FIELDS_MAX = 8;
/** Variable names a shell or loader gives meaning to: setting one would change what the bot's commands run. */
const BLOCKED_ENV =
	/^(PATH|HOME|USER|SHELL|PWD|IFS|ENV|BASH_ENV|PS[1-4]|PROMPT_COMMAND|LD_.*|DYLD_.*|NODE_OPTIONS|PYTHONPATH|PYTHONSTARTUP|PERL5LIB|RUBYOPT|GIT_SSH.*|GIT_ASKPASS|SSH_.*|EDITOR|VISUAL|PAGER|TMPDIR|XDG_.*|DISPLAY|KNIGHTCODE_.*)$/i;

/** Vault kinds as the security log names them. */
const VAULT_KIND: Record<VaultItem["kind"], string> = { api: "API credential", login: "login", env: "variable" };

/** A login's field names: its JSON keys, or username and password for the older "user:password" form. */
export function loginFields(value: string): string[] {
	try {
		const parsed = JSON.parse(value) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
			return Object.entries(parsed as Record<string, unknown>)
				.filter(([, field]) => typeof field === "string")
				.map(([name]) => name);
	} catch {
		// Not JSON: the older single-line form.
	}
	return value.includes(":") ? ["username", "password"] : ["password"];
}

/** Checks an item before it is sealed; throws `VaultInputError` with a sentence the person can act on. */
export function validateVaultInput(input: VaultInput): void {
	const name = input.name.trim();
	if (!name || name.length > VAULT_NAME_MAX) throw new VaultInputError(`A name has 1 to ${VAULT_NAME_MAX} characters.`);
	if (!input.value) throw new VaultInputError("Enter a value.");
	if (input.value.length > VAULT_VALUE_MAX) throw new VaultInputError("That value is too long for the vault.");
	if (input.kind === "env") {
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
			throw new VaultInputError(
				"A variable name has letters, digits and underscores, and does not start with a digit.",
			);
		if (BLOCKED_ENV.test(name))
			throw new VaultInputError(`${name} changes how commands run, so it cannot be set here.`);
	}
	if (input.kind === "login") {
		const fields = loginFields(input.value);
		if (fields.length === 0 || fields.length > LOGIN_FIELDS_MAX)
			throw new VaultInputError(`A login has 1 to ${LOGIN_FIELDS_MAX} fields.`);
		if (fields.some((field) => !/^[\w .-]{1,40}$/.test(field)))
			throw new VaultInputError("A field name has up to 40 letters, digits, spaces, dots or dashes.");
	}
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const aad = (id: string) => `vault:${id}`;

type Row = {
	id: string;
	kind: string;
	name: string;
	origin: string | null;
	injection: string | null;
	header: string | null;
	fields: string[] | null;
	created_at: string;
};
const COLUMNS = "id, kind, name, origin, injection, header, fields, created_at";

const toItem = (row: Row): VaultItem => ({
	id: row.id,
	kind: row.kind as VaultItem["kind"],
	name: row.name,
	...(row.origin ? { origin: row.origin } : {}),
	...(row.injection ? { injection: row.injection as NonNullable<VaultItem["injection"]> } : {}),
	...(row.header ? { header: row.header } : {}),
	...(row.kind === "login" ? { fields: row.fields ?? ["username", "password"] } : {}),
	createdAt: Number(row.created_at),
});

/**
 * Seals and stores an item, replacing one of the same kind and name. HTTPS origins only; a development server's own
 * local services (`localOrigins`) are the one exception. Runs in the account's scope.
 */
export async function vaultPut(
	sql: Sql,
	kek: CryptoKey,
	accountId: string,
	input: VaultInput,
	localOrigins: readonly string[] = [],
): Promise<VaultItem> {
	if (input.kind !== "env" && !/^https:\/\//.test(input.origin ?? "") && !localOrigins.includes(input.origin ?? ""))
		throw new VaultInputError("a credential needs an https origin");
	validateVaultInput(input);
	// A name is one item of its kind: saving it again replaces the old one, so a bot and its shell never have to guess
	// which of two same-named credentials (or variables) is meant.
	const replaced = await sql.query("DELETE FROM vault_items WHERE kind = $1 AND lower(name) = lower($2)", [
		input.kind,
		input.name.trim(),
	]);
	const id = `vault_${crypto.randomUUID()}`;
	const sealed = await seal(await accountDataKey(sql, kek, accountId), encoder.encode(input.value), aad(id));
	await sql.query(
		"INSERT INTO vault_items (id, account_id, kind, name, origin, injection, header, fields, sealed, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
		[
			id,
			accountId,
			input.kind,
			input.name.trim(),
			input.origin ?? null,
			input.kind === "api" ? (input.injection ?? "bearer") : null,
			input.kind === "api" && input.injection === "header" ? (input.header ?? null) : null,
			input.kind === "login" ? JSON.stringify(loginFields(input.value)) : null,
			sealed,
			Date.now(),
		],
	);
	const saved = toItem((await sql.query<Row>(`SELECT ${COLUMNS} FROM vault_items WHERE id = $1`, [id])).rows[0]!);
	await recordSecurityEvent(sql, accountId, {
		kind: "vault",
		text: `${replaced.rowCount ? "Replaced" : "Added"} the ${VAULT_KIND[saved.kind]} ${saved.name}${saved.origin ? ` for ${saved.origin}` : ""}`,
	});
	return saved;
}

/** Every item's metadata, newest first. No value ever leaves through here. Runs in the account's scope. */
export async function vaultList(sql: Sql): Promise<VaultItem[]> {
	const { rows } = await sql.query<Row>(`SELECT ${COLUMNS} FROM vault_items ORDER BY created_at DESC, id`);
	return rows.map(toItem);
}

/** Removes an item. Runs in the account's scope. */
export async function vaultDelete(sql: Sql, accountId: string, id: string): Promise<void> {
	const item = (await vaultList(sql)).find((candidate) => candidate.id === id);
	await sql.query("DELETE FROM vault_items WHERE id = $1", [id]);
	if (item)
		await recordSecurityEvent(sql, accountId, {
			kind: "vault",
			text: `Removed the ${VAULT_KIND[item.kind]} ${item.name}`,
		});
}

/** The value, for server-side tool code only; each reveal is recorded with its purpose. Runs in the account's scope. */
export async function vaultReveal(
	sql: Sql,
	kek: CryptoKey,
	accountId: string,
	id: string,
	purpose: RevealPurpose,
): Promise<string> {
	const value = await reveal(sql, kek, accountId, id, purpose);
	const item = (await vaultList(sql)).find((candidate) => candidate.id === id);
	await recordSecurityEvent(sql, accountId, {
		kind: "vault",
		text: `A bot ${purpose === "fill" ? "filled in" : "used"} the ${item ? VAULT_KIND[item.kind] : "credential"} ${item?.name ?? id}`,
	});
	return value;
}

/**
 * The command variables, exported into the bot's own shell (design section 21): server-side only. Each reveal is
 * recorded; the security log is not written per command, or every `ls` would add a line. Runs in the account's scope.
 */
export async function vaultEnvironment(sql: Sql, kek: CryptoKey, accountId: string): Promise<Record<string, string>> {
	const env: Record<string, string> = {};
	for (const item of (await vaultList(sql)).filter((candidate) => candidate.kind === "env"))
		env[item.name] = await reveal(sql, kek, accountId, item.id, "inject");
	return env;
}

async function reveal(
	sql: Sql,
	kek: CryptoKey,
	accountId: string,
	id: string,
	purpose: RevealPurpose,
): Promise<string> {
	const row = (await sql.query<{ sealed: string }>("SELECT sealed FROM vault_items WHERE id = $1", [id])).rows[0];
	if (!row) throw new Error("no such vault item");
	await sql.query("INSERT INTO vault_reveals (account_id, item_id, purpose, at) VALUES ($1, $2, $3, $4)", [
		accountId,
		id,
		purpose,
		Date.now(),
	]);
	return decoder.decode(await open(await accountDataKey(sql, kek, accountId), row.sealed, aad(id)));
}
