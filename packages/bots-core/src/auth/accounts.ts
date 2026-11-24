// Accounts and the identities that sign into them. One workspace per account in the MVP (spec section 15: data is
// keyed by account and workspace so teams can come later without moving it). Copied from the Worker's
// auth/accounts.ts; its edge changed from D1 to `Sql`.
import type { Sql } from "@knightcode/bots-ports";

export interface AccountRef {
	accountId: string;
	workspaceId: string;
}

/** Who may make a new account (SIGNUPS, OWNER_EMAIL): anyone, or on a personal install only the owner's address. */
export type Signups = { open: true } | { open: false; ownerEmail?: string };

/** Sign-in by someone with no account, on an install whose sign-ups are closed. */
export class SignupsClosed extends Error {
	constructor() {
		super("sign-ups are closed");
	}
}

/** Whether `email` may sign in: it has an account already, or sign-ups are open, or it is the owner's. */
export async function maySignIn(sql: Sql, signups: Signups, email: string): Promise<boolean> {
	if (signups.open || email === signups.ownerEmail) return true;
	const { rows } = await sql.query(
		"SELECT 1 FROM accounts WHERE email = $1 UNION ALL SELECT 1 FROM identities WHERE provider = 'email' AND subject = $1",
		[email],
	);
	return rows.length > 0;
}

/** A new account with its workspace. */
export async function createAccount(sql: Sql, profile: { email?: string; name?: string }): Promise<AccountRef> {
	const accountId = `acc_${crypto.randomUUID()}`;
	const workspaceId = `ws_${crypto.randomUUID()}`;
	await sql.query("INSERT INTO accounts (id, created_at, email, name, workspace_id) VALUES ($1, $2, $3, $4, $5)", [
		accountId,
		Date.now(),
		profile.email ?? null,
		profile.name ?? null,
		workspaceId,
	]);
	return { accountId, workspaceId };
}

export async function accountById(sql: Sql, accountId: string): Promise<AccountRef | undefined> {
	const { rows } = await sql.query<{ id: string; workspace_id: string }>(
		"SELECT id, workspace_id FROM accounts WHERE id = $1",
		[accountId],
	);
	return rows[0] ? { accountId: rows[0].id, workspaceId: rows[0].workspace_id } : undefined;
}

/**
 * The account an identity signs into, creating one on first sign-in. A verified email the provider vouches for joins
 * an existing account with that email; an unverified one never does, so no one can claim another person's account by
 * registering their address somewhere that does not check it. With sign-ups closed, only the owner's verified address
 * makes a new account; anyone else without one gets `SignupsClosed`. Runs in the system scope: no account is known yet.
 */
export async function accountForIdentity(
	sql: Sql,
	identity: { provider: string; subject: string; email?: string; emailVerified: boolean; name?: string },
	signups: Signups = { open: true },
): Promise<AccountRef & { created: boolean }> {
	const { rows: known } = await sql.query<{ account_id: string }>(
		"SELECT account_id FROM identities WHERE provider = $1 AND subject = $2",
		[identity.provider, identity.subject],
	);
	const existing = known[0] ? await accountById(sql, known[0].account_id) : undefined;
	if (existing) return { ...existing, created: false };
	const email = identity.email?.toLowerCase();
	const byEmail =
		email && identity.emailVerified
			? (await sql.query<{ id: string }>("SELECT id FROM accounts WHERE email = $1", [email])).rows[0]
			: undefined;
	if (!byEmail && !signups.open && !(identity.emailVerified && email === signups.ownerEmail)) throw new SignupsClosed();
	const account = byEmail
		? ((await accountById(sql, byEmail.id)) ?? (await createAccount(sql, { email, name: identity.name })))
		: await createAccount(sql, { email: identity.emailVerified ? email : undefined, name: identity.name });
	await sql.query(
		"INSERT INTO identities (provider, subject, account_id, email, created_at) VALUES ($1, $2, $3, $4, $5)",
		[identity.provider, identity.subject, account.accountId, email ?? null, Date.now()],
	);
	return { ...account, created: !byEmail };
}

/**
 * Adds a sign-in to `accountId`, as the signed-in owner asked from account settings, whatever its email.
 * "elsewhere" when that sign-in already opens another account (it is never moved), "already" when it opens this one.
 */
export async function linkIdentity(
	sql: Sql,
	accountId: string,
	identity: { provider: string; subject: string; email?: string | undefined },
): Promise<"linked" | "already" | "elsewhere"> {
	const { rows } = await sql.query<{ account_id: string }>(
		"SELECT account_id FROM identities WHERE provider = $1 AND subject = $2",
		[identity.provider, identity.subject],
	);
	if (rows[0]) return rows[0].account_id === accountId ? "already" : "elsewhere";
	await sql.query(
		"INSERT INTO identities (provider, subject, account_id, email, created_at) VALUES ($1, $2, $3, $4, $5)",
		[identity.provider, identity.subject, accountId, identity.email?.toLowerCase() ?? null, Date.now()],
	);
	return "linked";
}

/** The account's handle, if it has chosen one. */
export async function handleOf(sql: Sql, accountId: string): Promise<string | undefined> {
	const { rows } = await sql.query<{ handle: string }>("SELECT handle FROM handles WHERE account_id = $1", [accountId]);
	return rows[0]?.handle;
}

/** Whether the account was deleted for good (every job checks before it recreates anything). */
export async function isDeleted(sql: Sql, accountId: string): Promise<boolean> {
	const { rows } = await sql.query("SELECT 1 FROM deleted_accounts WHERE account_id = $1", [accountId]);
	return rows.length > 0;
}
