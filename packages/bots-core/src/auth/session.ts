// Web sessions (spec section 15): an HttpOnly, Secure, SameSite=Lax cookie holding a random token. Only the token's
// SHA-256 is stored, and revoking a session ends it at once. Copied from the Worker's auth/session.ts; its edges
// changed from D1 to `Database` and from `Request` to the cookie and header values the API passes in.
import type { SignedInDevice } from "@knightcode/bots-protocol";
import type { Database, Sql } from "@knightcode/bots-ports";
import { accountById } from "./accounts.ts";
import { cookie, randomToken, sha256 } from "./util.ts";

export const SESSION_COOKIE = "kb_session";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** A session's latest use is written at most this often. */
const SEEN_EVERY_MS = 60 * 60 * 1000;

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
	userAgent?: string,
): Promise<string> {
	return db.account(accountId, async (sql) => {
		const account = await accountById(sql, accountId);
		if (!account) throw new Error("no such account");
		const token = randomToken(32);
		const now = Date.now();
		await sql.query(
			"INSERT INTO sessions (id, account_id, workspace_id, client, created_at, expires_at, user_agent, last_seen_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $5)",
			[
				await sha256(token),
				accountId,
				account.workspaceId,
				client,
				now,
				now + SESSION_TTL_MS,
				userAgent?.trim().slice(0, 300) || null,
			],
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
		sql.query<{ account_id: string; workspace_id: string; client: Principal["client"]; last_seen_at: string | null }>(
			"SELECT account_id, workspace_id, client, last_seen_at FROM sessions WHERE id = $1 AND expires_at > $2 AND revoked_at IS NULL",
			[sessionId, Date.now()],
		),
	);
	const row = rows[0];
	if (!row) return undefined;
	// Its latest use, for the owner's list of signed-in devices: written once an hour, not on every request.
	if (Date.now() - Number(row.last_seen_at ?? 0) > SEEN_EVERY_MS)
		await db
			.system("session seen", (sql) =>
				sql.query("UPDATE sessions SET last_seen_at = $2 WHERE id = $1", [sessionId, Date.now()]),
			)
			.catch(() => undefined);
	return { accountId: row.account_id, workspaceId: row.workspace_id, client: row.client, sessionId };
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

/** How a device is named in the owner's list: its first 16 characters of the stored id, which alone reveal nothing. */
const deviceId = (sessionId: string) => sessionId.slice(0, 16);

/** The account's live sign-ins, newest use first; `current` marks the one asking. Runs in the account's scope. */
export async function listDevices(sql: Sql, current: string | undefined): Promise<SignedInDevice[]> {
	const { rows } = await sql.query<{
		id: string;
		client: Principal["client"];
		user_agent: string | null;
		created_at: string;
		last_seen_at: string | null;
	}>(
		"SELECT id, client, user_agent, created_at, last_seen_at FROM sessions WHERE expires_at > $1 AND revoked_at IS NULL ORDER BY COALESCE(last_seen_at, created_at) DESC LIMIT 50",
		[Date.now()],
	);
	return rows.map((row) => ({
		id: deviceId(row.id),
		name: deviceName(row.client, row.user_agent),
		signedInAt: Number(row.created_at),
		lastSeenAt: Number(row.last_seen_at ?? row.created_at),
		current: row.id === current,
	}));
}

/**
 * Signs out one device (`id` from the list), or every device but the one asking (`id` omitted). The asking one is never
 * signed out here: that is Sign out. Returns how many it ended. Runs in the account's scope.
 */
export async function signOutDevices(sql: Sql, current: string | undefined, id?: string): Promise<number> {
	const { rowCount } = await sql.query(
		`UPDATE sessions SET revoked_at = $1 WHERE revoked_at IS NULL AND expires_at > $1 AND id IS DISTINCT FROM $2${id ? " AND left(id, 16) = $3" : ""}`,
		id ? [Date.now(), current ?? null, id] : [Date.now(), current ?? null],
	);
	return rowCount ?? 0;
}

/** "Chrome on Windows", "Desktop app on macOS", or the client alone when the browser did not say. */
export function deviceName(client: Principal["client"], userAgent: string | null | undefined): string {
	const agent = userAgent ?? "";
	const system = /Windows/.test(agent)
		? "Windows"
		: /iPhone|iPad/.test(agent)
			? "iOS"
			: /Mac OS X|Macintosh/.test(agent)
				? "macOS"
				: /Android/.test(agent)
					? "Android"
					: /Linux/.test(agent)
						? "Linux"
						: undefined;
	const app =
		client === "desktop"
			? "Desktop app"
			: client === "cli"
				? "Command line"
				: /Edg\//.test(agent)
					? "Edge"
					: /Firefox\//.test(agent)
						? "Firefox"
						: /Chrome\//.test(agent)
							? "Chrome"
							: /Safari\//.test(agent)
								? "Safari"
								: "Browser";
	return system ? `${app} on ${system}` : app;
}
