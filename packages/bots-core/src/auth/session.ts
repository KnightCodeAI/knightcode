// Web sessions (spec section 15): an HttpOnly, Secure, SameSite=Lax cookie holding a random token. Only the token's
// SHA-256 is stored, and revoking a session ends it at once. Copied from the Worker's auth/session.ts; its edges
// changed from D1 to `Database` and from `Request` to the cookie and header values the API passes in.
import type { Database } from "@knightcode/bots-ports";
import { accountById } from "./accounts.ts";
import { cookie, randomToken, sha256 } from "./util.ts";

export const SESSION_COOKIE = "kb_session";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Who is making a request: the account, its workspace, and which client. Checked against every object. */
export type Principal = {
	accountId: string;
	workspaceId: string;
	client: "web" | "desktop" | "cli";
	/** The session this principal came from (its stored id); tickets and sockets end when it is revoked. */
	sessionId?: string;
};

/** A new session for the account; the returned token goes in the cookie and nowhere else. */
export async function issueSession(
	db: Database,
	accountId: string,
	client: Principal["client"] = "web",
): Promise<string> {
	return db.account(accountId, async (sql) => {
		const account = await accountById(sql, accountId);
		if (!account) throw new Error("no such account");
		const token = randomToken(32);
		const now = Date.now();
		await sql.query(
			"INSERT INTO sessions (id, account_id, workspace_id, client, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6)",
			[await sha256(token), accountId, account.workspaceId, client, now, now + SESSION_TTL_MS],
		);
		return token;
	});
}

/** The Set-Cookie value for a session token. */
export function sessionCookie(token: string): string {
	return cookie(SESSION_COOKIE, token, { maxAgeSeconds: SESSION_TTL_MS / 1000 });
}

/** The Set-Cookie value that clears the session cookie. */
export const CLEAR_SESSION_COOKIE = cookie(SESSION_COOKIE, "", { maxAgeSeconds: 0 });

/** What a request carries that may name a session: the cookie, or a native client's bearer token. */
export interface SessionCredentials {
	cookie?: string;
	authorization?: string;
}

/**
 * The principal behind the request's session, if it is live: the web app's cookie, or a native client's bearer token
 * (the desktop app's main process, which keeps its session in the OS keychain). Read in the system scope: the
 * account is what this finds out.
 */
export async function readSession(db: Database, credentials: SessionCredentials): Promise<Principal | undefined> {
	const bearer = /^Bearer (\S+)$/.exec(credentials.authorization ?? "")?.[1];
	const token = bearer ?? credentials.cookie;
	if (!token) return undefined;
	const sessionId = await sha256(token);
	const { rows } = await db.system("read session", (sql) =>
		sql.query<{ account_id: string; workspace_id: string; client: Principal["client"] }>(
			"SELECT account_id, workspace_id, client FROM sessions WHERE id = $1 AND expires_at > $2 AND revoked_at IS NULL",
			[sessionId, Date.now()],
		),
	);
	const row = rows[0];
	return row ? { accountId: row.account_id, workspaceId: row.workspace_id, client: row.client, sessionId } : undefined;
}

/** Whether the session is still live: not expired and not revoked. */
export async function sessionLive(db: Database, accountId: string, sessionId: string): Promise<boolean> {
	const { rows } = await db.account(accountId, (sql) =>
		sql.query("SELECT 1 FROM sessions WHERE id = $1 AND expires_at > $2 AND revoked_at IS NULL", [
			sessionId,
			Date.now(),
		]),
	);
	return rows.length > 0;
}

/** Ends the session the cookie names, if any. */
export async function revokeSession(db: Database, cookieToken: string | undefined): Promise<void> {
	if (!cookieToken) return;
	const sessionId = await sha256(cookieToken);
	await db.system("sign out", (sql) =>
		sql.query("UPDATE sessions SET revoked_at = $1 WHERE id = $2", [Date.now(), sessionId]),
	);
}
