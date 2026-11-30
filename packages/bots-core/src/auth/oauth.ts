// Sign-in with GitHub or Google (spec sections 4 and 21). The state is random, kept server-side for ten minutes,
// bound to the browser by a cookie and used once, so no one can finish a sign-in started in another browser (login
// CSRF). Copied from the Worker's auth/oauth.ts; its edges changed: D1 to `Database`, `env` to `OAuthConfig`, and the
// Response it built to a plain redirect the API turns into one. Tests point the endpoints at the emulators.
import type { Database } from "@knightcode/bots-ports";
import {
	type AccountRef,
	accountForIdentity,
	handleOf,
	linkIdentity,
	type Signups,
	SignupsClosed,
} from "./accounts.ts";
import { issueSession, sessionCookie } from "./session.ts";
import { cookie, randomToken, safeNext } from "./util.ts";

export type OAuthProvider = "github" | "google";

const STATE_COOKIE = "kb_oauth";
const STATE_TTL_MS = 10 * 60 * 1000;

/** What sign-in needs from configuration: this site's origin, the OAuth apps, and (tests) the emulators' origins. */
export interface OAuthConfig {
	appOrigin: string;
	github: { clientId: string; clientSecret: string };
	google: { clientId: string; clientSecret: string };
	emulateGithubUrl?: string;
	emulateGoogleUrl?: string;
	fetch?: typeof fetch;
	/** Who may make a new account; open when not given. */
	signups?: Signups;
}

/** A redirect the API sends: where to, and the cookies to set. */
export interface Redirect {
	location: string;
	cookies: string[];
}

interface Endpoints {
	authorize: string;
	token: string;
	profile: string;
	emails?: string;
	scope: string;
	clientId: string;
	clientSecret: string;
}

function endpoints(config: OAuthConfig, provider: OAuthProvider): Endpoints {
	if (provider === "github") {
		const web = config.emulateGithubUrl ?? "https://github.com";
		const api = config.emulateGithubUrl ?? "https://api.github.com";
		return {
			authorize: `${web}/login/oauth/authorize`,
			token: `${web}/login/oauth/access_token`,
			profile: `${api}/user`,
			emails: `${api}/user/emails`,
			scope: "read:user user:email",
			...config.github,
		};
	}
	const emulator = config.emulateGoogleUrl;
	return {
		authorize: `${emulator ?? "https://accounts.google.com"}/o/oauth2/v2/auth`,
		token: emulator ? `${emulator}/oauth2/token` : "https://oauth2.googleapis.com/token",
		profile: emulator ? `${emulator}/oauth2/v2/userinfo` : "https://openidconnect.googleapis.com/v1/userinfo",
		scope: "openid email profile",
		...config.google,
	};
}

const callbackUrl = (config: OAuthConfig, provider: OAuthProvider) => `${config.appOrigin}/auth/${provider}/callback`;

/**
 * Sends the browser to the provider's consent page; `next` is where to land afterwards (this site only). With
 * `linkAccountId` (the signed-in owner's account) the provider's sign-in is added to that account instead.
 */
export async function startOAuth(
	db: Database,
	config: OAuthConfig,
	provider: OAuthProvider,
	next: string,
	linkAccountId?: string,
): Promise<Redirect> {
	const endpoint = endpoints(config, provider);
	const state = randomToken(24);
	await db.system("start sign-in", (sql) =>
		sql.query(
			"INSERT INTO oauth_states (state, provider, next, created_at, link_account_id) VALUES ($1, $2, $3, $4, $5)",
			[state, provider, safeNext(next), Date.now(), linkAccountId ?? null],
		),
	);
	const url = new URL(endpoint.authorize);
	url.searchParams.set("client_id", endpoint.clientId);
	url.searchParams.set("redirect_uri", callbackUrl(config, provider));
	url.searchParams.set("scope", endpoint.scope);
	url.searchParams.set("state", state);
	if (provider === "google") url.searchParams.set("response_type", "code");
	return {
		location: url.toString(),
		cookies: [cookie(STATE_COOKIE, state, { path: "/auth", maxAgeSeconds: STATE_TTL_MS / 1000 })],
	};
}

/** Where a failed sign-in lands; the reason is a short code, never a provider's message. */
function failed(reason: string): Redirect {
	return {
		location: `/signin?error=${reason}`,
		cookies: [cookie(STATE_COOKIE, "", { path: "/auth", maxAgeSeconds: 0 })],
	};
}

/** What the provider's redirect back carries. */
export interface OAuthCallback {
	provider: string;
	state: string;
	code: string;
	/** The state cookie the browser sent back. */
	stateCookie: string | undefined;
	/** The account the browser is signed in to, if any: a link finishes only in the account that started it. */
	sessionAccountId?: string | undefined;
	/** The browser that is signing in, as it names itself: shown in the owner's list of signed-in devices. */
	userAgent?: string | undefined;
}

/** Where a link of a second sign-in lands when it cannot be made; the account page says why. */
function linkFailed(next: string, provider: OAuthProvider, reason: string): Redirect {
	const url = new URL(next, "https://app.invalid");
	url.searchParams.set("link_error", reason);
	url.searchParams.set("link", provider);
	return {
		location: `${url.pathname}${url.search}`,
		cookies: [cookie(STATE_COOKIE, "", { path: "/auth", maxAgeSeconds: 0 })],
	};
}

/**
 * The provider's redirect back: checks and spends the state, trades the code for a token, reads the profile, signs
 * the account in (creating it on first sign-in) and sends a new account to choose its handle. `signedIn` is told the
 * account (the security log).
 */
export async function completeOAuth(
	db: Database,
	config: OAuthConfig,
	callback: OAuthCallback,
	signedIn?: (accountId: string, provider: OAuthProvider, linked: boolean) => Promise<void>,
): Promise<Redirect> {
	const provider = callback.provider as OAuthProvider;
	if (provider !== "github" && provider !== "google") return failed("provider");
	const { state, code } = callback;
	if (!state || !code || callback.stateCookie !== state) return failed("state");
	const { rows } = await db.system("finish sign-in", (sql) =>
		sql.query<{ next: string; created_at: string; link_account_id: string | null }>(
			"DELETE FROM oauth_states WHERE state = $1 AND provider = $2 RETURNING next, created_at, link_account_id",
			[state, provider],
		),
	);
	const stored = rows[0];
	if (!stored || Date.now() - Number(stored.created_at) > STATE_TTL_MS) return failed("state");
	const linking = stored.link_account_id ?? undefined;
	// A link started in one account finishes in that account only: not after a sign-out, nor in another account.
	if (linking && callback.sessionAccountId !== linking) return failed("state");

	const http = config.fetch ?? fetch;
	const endpoint = endpoints(config, provider);
	const token = await http(endpoint.token, {
		method: "POST",
		headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			client_id: endpoint.clientId,
			client_secret: endpoint.clientSecret,
			code,
			redirect_uri: callbackUrl(config, provider),
			grant_type: "authorization_code",
		}),
	});
	const grant = (await token.json().catch(() => ({}))) as { access_token?: string };
	if (!token.ok || !grant.access_token) return failed("token");
	const auth = {
		authorization: `Bearer ${grant.access_token}`,
		accept: "application/json",
		"user-agent": "KnightCode Bots",
	};

	const profileResponse = await http(endpoint.profile, { headers: auth });
	if (!profileResponse.ok) return failed("profile");
	const profile = (await profileResponse.json()) as Record<string, unknown>;
	let identity: { subject: string; email?: string; emailVerified: boolean; name?: string };
	if (provider === "github") {
		const emails = endpoint.emails ? await http(endpoint.emails, { headers: auth }) : undefined;
		const list = emails?.ok ? ((await emails.json()) as { email: string; primary: boolean; verified: boolean }[]) : [];
		const primary = list.find((entry) => entry.primary) ?? list[0];
		identity = {
			subject: String(profile.id),
			email: primary?.email,
			emailVerified: primary?.verified === true,
			name: typeof profile.name === "string" ? profile.name : String(profile.login ?? ""),
		};
	} else {
		identity = {
			subject: String(profile.sub ?? profile.id),
			email: typeof profile.email === "string" ? profile.email : undefined,
			emailVerified: profile.email_verified === true || profile.verified_email === true,
			name: typeof profile.name === "string" ? profile.name : undefined,
		};
	}
	if (!identity.subject || identity.subject === "undefined") return failed("profile");

	if (linking) {
		const result = await db.system("link sign-in", (sql) =>
			linkIdentity(sql, linking, { provider, subject: identity.subject, email: identity.email }),
		);
		if (result === "elsewhere") return linkFailed(stored.next, provider, "elsewhere");
		if (result === "linked")
			await signedIn?.(linking, provider, true).catch((error: unknown) => console.error("security log", error));
		return { location: stored.next, cookies: [cookie(STATE_COOKIE, "", { path: "/auth", maxAgeSeconds: 0 })] };
	}

	let account: AccountRef;
	try {
		account = await db.system("sign in", (sql) => accountForIdentity(sql, { provider, ...identity }, config.signups));
	} catch (error) {
		if (error instanceof SignupsClosed) return failed("signups_closed");
		throw error;
	}
	const session = await issueSession(db, account.accountId, "web", callback.userAgent);
	await signedIn?.(account.accountId, provider, false).catch((error: unknown) => console.error("security log", error));
	const handle = await db.account(account.accountId, (sql) => handleOf(sql, account.accountId));
	const next = handle ? stored.next : `/handle?next=${encodeURIComponent(stored.next)}`;
	return {
		location: next,
		cookies: [sessionCookie(session), cookie(STATE_COOKIE, "", { path: "/auth", maxAgeSeconds: 0 })],
	};
}

export { STATE_COOKIE };
