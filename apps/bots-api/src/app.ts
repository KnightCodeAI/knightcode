// The API's HTTP app: health, sign-in (`/auth/*`), the app's routes (`/api/*`, one registration per route of the
// protocol's table, so the router matches them and each can carry its own middleware), the webhooks, the development
// routes (`/__dev/*`, only when enabled) and the web app's files with the single-page fallback. A route's ids are its
// path params; everything else it takes is its JSON body, never the address.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { type FakeSeed, PAGE_CSP, pageDocument, parse, ProtocolError, type Route, ROUTES, type RouteName, type RouteRequest } from "@knightcode/bots-protocol";
import { deleteAccountRows, markDeleted, recordSecurityEvent, revokeIntegrations } from "@knightcode/bots-core/account";
import {
	addInboxItem,
	beginPasskey,
	codingPullRequestClosed,
	codingRunLive,
	codingStatus,
	finishPasskey,
	nudgeAppEvent,
	publicOnlyFetch,
	revokeBilling,
} from "@knightcode/bots-adapters";
import { bearer, codingCredential, verifyRunToken } from "@knightcode/bots-core/runs";
import { accountCredentials } from "@knightcode/bots-core/vault";
import { stripeBillingFor } from "@knightcode/bots-adapters/providers/payment-wallet/stripe";
import { applyBilling, billingChanges, type StripeEvent, verifyStripeSignature } from "@knightcode/bots-core/billing";
import { BotError } from "@knightcode/bots-core/bots";
import { isDeleted } from "@knightcode/bots-core/auth";
import { isSandboxRequest, panelKey, panelResponse, readPanelToken } from "@knightcode/bots-core/connectors";
import type { Database, IntegrationProvider, ObjectStorage } from "@knightcode/bots-ports";
import { guardedFetch } from "@knightcode/bots-core/connectors";
import { deleteAccountObjects, getFile } from "@knightcode/bots-core/files";
import { pageMarkdown, sharedPage } from "@knightcode/bots-core/pages";
import {
	CLEAR_SESSION_COOKIE,
	sha256,
	randomToken,
	completeOAuth,
	createAccount,
	handleOf,
	issueSession,
	type OAuthConfig,
	type Principal,
	readSession,
	revokeSession,
	safeNext,
	SESSION_COOKIE,
	sendEmailCode,
	sessionCookie,
	STATE_COOKIE,
	startOAuth,
	type SendMail,
	SignupsClosed,
	TooManyCodes,
	verifyEmailCode,
	verifyTicket,
} from "@knightcode/bots-core/auth";
import {
	type ChannelRouting,
	type ChatAppMessage,
	type ChatAppRouting,
	chatAppMessages,
	type InboundMessage,
	receiveMail,
	slackChannelMessages,
	slackChannelPost,
	slackDirect,
	slackDirectMessages,
	telegramMessages,
	verifySlack,
} from "@knightcode/bots-core/channels";
import { verifyInboundMail } from "@knightcode/bots-core/mail";
import {
	appDelivery,
	asOutsideText,
	connectionOwner,
	githubDelivery,
	readableEvent,
	recordInstallation,
	slackEvent,
	feedAccount,
	routineFeed,
	RoutineStore,
	routesFor,
	type TriggerEvent,
	webhookEvent,
	webhookSkip,
} from "@knightcode/bots-core/routines";
import type { AccountConnectors } from "@knightcode/bots-core/connectors";
import { migrationsAtHead } from "@knightcode/bots-db";
import type pg from "pg";
import { mountPublicApi } from "./public-api.ts";
import { sharedTeam } from "./team-links.ts";
import { type Handler, HANDLERS, HttpError, type RouteDependencies } from "./routes.ts";

export interface AppDependencies {
	pool: Pick<pg.Pool, "query">;
	expectedMigrations: readonly string[];
	/** The routes' dependencies; without them only health is served (phase 1's tests). */
	routes?: RouteDependencies & {
		oauth: OAuthConfig;
		/** The site's own origin (APP_ORIGIN): a proxy or tunnel changes the request's, not this. */
		appOrigin: string;
		/** The desktop renderer's origin: its API calls (with a ticket) are allowed across origins, nothing else is. */
		desktopOrigin: string;
		/** `/__dev/*`: development and browser tests only, never in a deployment. */
		devRoutes: boolean;
		/** `/__dev/seed`: loads a seed world into the account (dev-seed.ts). */
		devSeed?: (accountId: string, seed: FakeSeed) => Promise<{ bots: number }>;
		/** The built web app (apps/bots/web/dist), when this process serves it. */
		webRoot?: string;
		/** Stops the account's bots everywhere and waits until none runs, before its rows are deleted. */
		stopBots(accountId: string): Promise<void>;
		/** MCP App panels: their bodies in storage, and the origins that may frame them besides the app's. */
		panels: { storage: ObjectStorage; ancestors: readonly string[] };
		/** The integration provider, whose connections an account's deletion revokes first. */
		integration?: IntegrationProvider;
		/** A sign-in line in the account's security log; a failure to write it never stops the sign-in. */
		signedIn(accountId: string, text: string): Promise<void>;
		/** Sends sign-in codes; undefined when mail is not set up. */
		sendMail?: SendMail;
		/** Routine events: each reaches the routines its key names; how many fired. */
		routines: {
			dispatch(event: TriggerEvent, perAccount?: (accountId: string) => Promise<Record<string, string | undefined>>): Promise<number>;
			/** What only the account knows about a Slack event: its own Slack user, and the channel's and person's names. */
			slackNames(event: TriggerEvent): (accountId: string) => Promise<Record<string, string | undefined>>;
			/** The GitHub App's webhook secret and id; undefined when the app is not set up. */
			github?: { webhookSecret: string | undefined; appId: string };
			/** The integration provider's event secret. */
			appEventsSecret?: string;
			/** The account's connectors, for an app event's title and a notice. */
			connectors(accountId: string): AccountConnectors;
		};
		/** Chat apps and mail: their webhooks route messages to bots, and Slack's install returns here. */
		channels: {
			routing: ChannelRouting;
			/** Telegram's webhook check; undefined when Telegram is not set up. */
			telegram?: { verify(request: Request): Promise<InboundMessage[] | undefined> };
			slackSigningSecret?: string;
			inboundMailSecret?: string;
			/** Records Slack's install for the account that started it; the outcome Settings shows. */
			completeSlackInstall(query: { state?: string; code?: string }): Promise<string>;
			/** The meeting service's status webhook: checked, then its meeting moved on (and its notes started). */
			meetings?: {
				verify(input: { id: string; timestamp: string; signature: string; raw: string }): Promise<{ providerId: string; status?: "joining" | "waiting" | "in_call" | "ended" | "done" | "failed"; reason?: string; transcriptReady?: boolean } | undefined>;
				status(event: { providerId: string; status?: "joining" | "waiting" | "in_call" | "ended" | "done" | "failed"; reason?: string; transcriptReady?: boolean }): Promise<void>;
			};
			/** The chat apps linked by a code whose messages arrive by webhook; each undefined when not set up. */
			chatApps: {
				routing: ChatAppRouting;
				whatsapp?: { challenge(query: URLSearchParams): string | undefined; verify(request: Request): Promise<ChatAppMessage[] | undefined> };
				teams?: { verify(request: Request): Promise<ChatAppMessage[] | undefined> };
				googleChat?: { verify(request: Request): Promise<ChatAppMessage[] | undefined> };
				imessage: { verify(accountId: string, secret: string, request: Request): Promise<ChatAppMessage[] | undefined> };
			};
		};
	};
}

/** The largest request body the API reads. */
export const REQUEST_BODY_MAX = 100 * 1024 * 1024;

/** Builds the app; `main` serves it, tests call `app.request`. */
export function createApp(dependencies: AppDependencies): Hono {
	const app = new Hono();
	const routes = dependencies.routes;
	// Every body is read whole (JSON, a file as base64): one larger than this is refused before it is read, as the
	// Worker platform refused any request over 100 MB.
	app.use(
		"*",
		bodyLimit({
			maxSize: REQUEST_BODY_MAX,
			onError: (c) => c.json({ error: "too_large", message: "That is more than 100 MB; send something smaller." }, 413),
		}),
	);
	// The sandbox origin serves app panels and nothing else: no API, no session, no app, no health.
	if (routes) app.use("*", async (c, next) => (isSandboxRequest(new URL(c.req.url), routes.connectorRoutes.sandboxOrigin) ? servePanel(c, routes) : next()));
	app.get("/healthz", (c) => c.json({ ok: true }));
	// The Worker answered /health; kept so existing checks keep working.
	app.get("/health", (c) => c.json({ ok: true }));
	app.get("/readyz", async (c) => {
		const ready = await readiness(dependencies);
		return c.json(ready, ready.ok ? 200 : 503);
	});
	if (routes) {
		app.use("/api/*", async (c, next) => {
			const origin = c.req.header("origin");
			if (origin !== routes.desktopOrigin || c.req.header("upgrade")?.toLowerCase() === "websocket") return next();
			if (c.req.method === "OPTIONS")
				return c.body(null, 204, {
					"access-control-allow-origin": origin,
					"access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE",
					"access-control-allow-headers": "authorization, content-type",
					"access-control-max-age": "600",
					vary: "origin",
				});
			await next();
			c.res.headers.set("access-control-allow-origin", origin);
			c.res.headers.set("vary", "origin");
		});
		// Cookie-authenticated state changes must come from this site (spec section 15).
		app.use("/api/*", async (c, next) => (crossOrigin(c, routes.appOrigin) ? c.json({ error: "forbidden_origin" }, 403) : next()));
		app.use("/auth/*", async (c, next) => (crossOrigin(c, routes.appOrigin) ? c.json({ error: "forbidden_origin" }, 403) : next()));
		mountAuth(app, routes);
		if (routes.devRoutes) mountDev(app, routes);
		mountHooks(app, routes);
		mountCodingRuns(app, routes, routes.sessionSecret);
		// A site's icon for a link in the chat, fetched here so the browser never contacts the site.
		app.get("/api/favicon/:host{[a-zA-Z0-9.-]{1,253}}", (c) => siteIcon(c, routes, c.req.param("host").toLowerCase()));
		// Deleting the account: the owner types their handle to confirm.
		app.post("/api/account/delete", async (c) => {
			const principal = await readSession(routes.database, credentials(c));
			if (!principal) return c.json({ error: "unauthorized" }, 401);
			const { confirm } = (await c.req.json().catch(() => ({}))) as { confirm?: unknown };
			const handle = await routes.database.system("delete: handle", (sql) => handleOf(sql, principal.accountId));
			if (!handle || confirm !== handle) return c.json({ error: "confirm_mismatch", message: "type your handle to confirm" }, 400);
			await deleteEverything(routes, principal.accountId);
			c.header("set-cookie", CLEAR_SESSION_COOKIE);
			return c.json({ ok: true });
		});
		// A computer screen: the token in the URL is the capability (its socket is served with the others).
		app.get("/api/computer/screen/:token", (c) => routes.computerRoutes.screens.page(c.req.param("token"), new URL(c.req.url)));
		app.get("/api/computer/screen/:token/assets/*", (c) => {
			const prefix = `/api/computer/screen/${c.req.param("token")}/assets/`;
			return routes.computerRoutes.screens.asset(c.req.param("token"), new URL(c.req.url).pathname.slice(prefix.length));
		});
		app.get("/api/files/:id/content", (c) => fileContent(c, routes));
		app.get("/api/mcp/callback", (c) => serverSignedIn(c, routes));
		// The protocol's routes, each its own registration; one served above (deleting the account) has no handler here.
		for (const route of ROUTES) {
			const handler = HANDLERS[route.name] as Handler<RouteName> | undefined;
			if (handler) app.on(route.method, route.path, (c) => api(c, routes, route, handler));
		}
		app.all("/api/*", (c) => c.json({ error: "not_found" }, 404));
		// Scripts and other agents, with an API key (never the cookie).
		mountPublicApi(app, { pool: routes.pool, database: routes.database, toBot: routes.channels.routing.toBot, appOrigin: routes.appOrigin });
		app.get("/p/:token{[A-Za-z0-9_-]{16,64}}", (c) => sharedPageResponse(c, routes));
		// A team file shared by link: its JSON, for New bot, Import (any site may read it; it holds no secrets).
		app.get("/t/:token{[A-Za-z0-9_-]{16,64}}", async (c) => {
			const team = await sharedTeam(routes, c.req.param("token") ?? "");
			if (!team) return c.json({ error: "not_found", message: "No team is shared at this link any more." }, 404);
			return c.json(team, 200, { "cache-control": "no-store", "access-control-allow-origin": "*", "x-content-type-options": "nosniff" });
		});
		if (routes.webRoot) mountWeb(app, routes.webRoot);
	}
	app.notFound((c) => c.json({ error: "not_found" }, 404));
	return app;
}

type Routes = NonNullable<AppDependencies["routes"]>;

const cookieOf = (c: Context, name: string) => {
	for (const part of (c.req.header("cookie") ?? "").split(";")) {
		const [key, ...value] = part.trim().split("=");
		if (key === name) return value.join("=");
	}
	return undefined;
};

const credentials = (c: Context) => ({ cookie: cookieOf(c, SESSION_COOKIE), authorization: c.req.header("authorization") });

function crossOrigin(c: Context, appOrigin: string): boolean {
	// Sockets authenticate in band (a ticket in the first frame), never with the cookie.
	if (c.req.header("upgrade")?.toLowerCase() === "websocket") return false;
	if (["GET", "HEAD", "OPTIONS"].includes(c.req.method)) return false;
	// A bearer session or a ticket is sent deliberately, never by the browser on its own: no cross-site risk.
	if (c.req.header("authorization")) return false;
	// The desktop app trades a one-time code here; the code is the credential, not a cookie.
	if (new URL(c.req.url).pathname === "/auth/desktop/exchange") return false;
	// Behind a proxy or tunnel the request's own address is not the site's, so APP_ORIGIN counts too.
	const origin = c.req.header("origin");
	return origin !== new URL(c.req.url).origin && origin !== appOrigin;
}

function mountAuth(app: Hono, routes: Routes): void {
	for (const provider of ["github", "google"] as const) {
		app.get(`/auth/${provider}`, async (c) => redirect(c, await startOAuth(routes.database, routes.oauth, provider, c.req.query("next") ?? "/")));
		// From account settings: the provider's sign-in is added to the signed-in account. A form POST, so another site
		// cannot start it (the cross-origin check), which a GET could.
		app.post(`/auth/${provider}/link`, async (c) => {
			const principal = await readSession(routes.database, credentials(c));
			if (!principal) return c.redirect("/signin", 303);
			return redirect(c, await startOAuth(routes.database, routes.oauth, provider, c.req.query("next") ?? "/settings/account", principal.accountId), 303);
		});
		app.get(`/auth/${provider}/callback`, async (c) => {
			const session = await readSession(routes.database, credentials(c));
			return redirect(
				c,
				await completeOAuth(
					routes.database,
					routes.oauth,
					{
						provider,
						state: c.req.query("state") ?? "",
						code: c.req.query("code") ?? "",
						stateCookie: cookieOf(c, STATE_COOKIE),
						sessionAccountId: session?.accountId,
						userAgent: c.req.header("user-agent"),
					},
					(accountId, signedInWith, linked) => {
						const name = signedInWith === "github" ? "GitHub" : "Google";
						return routes.signedIn(accountId, linked ? `Linked ${name} sign-in to your account` : `Signed in on the web with ${name}`);
					},
				),
			);
		});
	}
	app.post("/auth/email", async (c) => {
		const { email } = (await c.req.json().catch(() => ({}))) as { email?: unknown };
		if (typeof email !== "string") return c.json({ error: "bad_request" }, 400);
		try {
			// Without mail set up no code can be sent, as the Worker without its binding.
			await sendEmailCode(routes.database, routes.sessionSecret, routes.sendMail, email, routes.oauth.signups);
		} catch (error) {
			if (error instanceof TooManyCodes) return c.json({ error: "too_many_codes" }, 429);
			if (error instanceof SignupsClosed) return c.json({ error: "signups_closed" }, 403);
			return c.json({ error: "email_unavailable" }, 400);
		}
		return c.json({ ok: true });
	});
	// The desktop app signs in through the browser: a signed-in browser hands it a one-time code for its state.
	app.get("/auth/desktop", async (c) => {
		const state = c.req.query("state") ?? "";
		if (!/^[A-Za-z0-9_-]{16,128}$/.test(state)) return c.json({ error: "bad_request" }, 400);
		const principal = await readSession(routes.database, credentials(c));
		if (!principal)
			return c.redirect(new URL(`/signin?next=${encodeURIComponent(`/auth/desktop?state=${state}`)}`, routes.appOrigin).href, 302);
		const code = randomToken(24);
		await routes.database.account(principal.accountId, async (sql) =>
			sql.query("INSERT INTO desktop_codes (code_hash, account_id, state, expires_at) VALUES ($1, $2, $3, $4)", [
				await sha256(code),
				principal.accountId,
				state,
				Date.now() + 5 * 60_000,
			]),
		);
		return new Response(null, { status: 302, headers: { location: `knightcode://bots-signin?code=${code}&state=${state}` } });
	});
	app.post("/auth/desktop/exchange", async (c) => {
		const { code, state } = (await c.req.json().catch(() => ({}))) as { code?: unknown; state?: unknown };
		if (typeof code !== "string" || typeof state !== "string") return c.json({ error: "bad_request" }, 400);
		const hash = await sha256(code);
		const row = await routes.database.system("desktop: exchange", async (sql) =>
			(
				await sql.query<{ account_id: string; state: string; expires_at: string }>(
					"DELETE FROM desktop_codes WHERE code_hash = $1 RETURNING account_id, state, expires_at",
					[hash],
				)
			).rows[0],
		);
		if (!row || row.state !== state || Number(row.expires_at) <= Date.now()) return c.json({ error: "invalid_code" }, 401);
		await routes.signedIn(row.account_id, "Signed in on the desktop app");
		return c.json({ token: await issueSession(routes.database, row.account_id, "desktop", c.req.header("user-agent")), accountId: row.account_id });
	});
	// Passkeys: options for a ceremony (a registration when signed in, else a sign-in), and its answer.
	app.post("/auth/passkey/options", async (c) => {
		const principal = await readSession(routes.database, credentials(c));
		return c.json(await beginPasskey(routes.database, routes.appOrigin, principal?.accountId));
	});
	app.post("/auth/passkey", async (c) => {
		const accountId = await finishPasskey(routes.database, routes.appOrigin, await c.req.json().catch(() => undefined));
		if (!accountId) return c.json({ error: "invalid_passkey" }, 401);
		const token = await issueSession(routes.database, accountId, "web", c.req.header("user-agent"));
		await routes.signedIn(accountId, "Signed in on the web with a passkey");
		c.header("set-cookie", sessionCookie(token));
		return c.json({ ok: true });
	});
	app.post("/auth/email/verify", async (c) => {
		const { email, code, next } = (await c.req.json().catch(() => ({}))) as { email?: unknown; code?: unknown; next?: unknown };
		const accountId =
			typeof email === "string" && typeof code === "string" ? await verifyEmailCode(routes.database, routes.sessionSecret, email, code, routes.oauth.signups) : undefined;
		if (!accountId) return c.json({ error: "invalid_code" }, 401);
		const token = await issueSession(routes.database, accountId, "web", c.req.header("user-agent"));
		await routes.signedIn(accountId, "Signed in on the web");
		c.header("set-cookie", sessionCookie(token));
		return c.json({ ok: true, next: safeNext(typeof next === "string" ? next : "/") });
	});
	// Slack's redirect back after "Add to Slack": Settings, Chat apps shows the outcome.
	app.get("/auth/slack/callback", async (c) => {
		const outcome = await routes.channels.completeSlackInstall({ state: c.req.query("state") ?? "", code: c.req.query("code") ?? "" });
		return c.redirect(new URL(`/settings/channels?slack=${outcome}`, routes.appOrigin).href, 302);
	});
	app.post("/auth/sign-out", async (c) => {
		await revokeSession(routes.database, cookieOf(c, SESSION_COOKIE));
		c.header("set-cookie", CLEAR_SESSION_COOKIE);
		return c.json({ ok: true });
	});
	app.all("/auth/*", (c) => c.json({ error: "not_found" }, 404));
}

/**
 * The webhooks (the Worker's /hooks/telegram, /hooks/slack and /hooks/w branches, and its email handler as /hooks/email
 * from the forwarding Worker, and the routine event sources /hooks/github and /hooks/composio). Each is checked before
 * anything is read.
 */
function mountHooks(app: Hono, routes: Routes): void {
	const { channels } = routes;
	app.post("/hooks/telegram", async (c) => {
		const messages = await channels.telegram?.verify(c.req.raw);
		if (messages === undefined) return c.json({ error: "unauthorized" }, 401);
		await telegramMessages(channels.routing, messages);
		return c.json({ ok: true });
	});
	app.post("/hooks/slack", async (c) => {
		// Slack's endpoint check is answered only on a correctly signed request.
		const body = await verifySlack(c.req.raw, channels.slackSigningSecret);
		if (body === undefined) return c.json({ error: "unauthorized" }, 401);
		const parsed = JSON.parse(body) as { type?: string; challenge?: string };
		if (parsed.type === "url_verification") return c.json({ challenge: parsed.challenge });
		// Slack resends an event it did not hear back about within 3 s; the first delivery is still being handled.
		if (c.req.header("x-slack-retry-reason") === "http_timeout") return c.json({ ok: true, fired: 0 });
		await slackDirect(channels.routing, slackDirectMessages(body));
		for (const message of slackChannelMessages(body)) await slackChannelPost(channels.routing, message);
		const event = slackEvent(body);
		return c.json({ ok: true, fired: event ? await routes.routines.dispatch(event, routes.routines.slackNames(event)) : 0 });
	});
	app.post("/hooks/github", async (c) => {
		const github = routes.routines.github;
		const delivery = github
			? await githubDelivery({ event: c.req.header("x-github-event") ?? "", signature: c.req.header("x-hub-signature-256") ?? "", raw: await c.req.text() }, github)
			: undefined;
		if (!delivery) return c.json({ error: "unauthorized" }, 401);
		// The app was installed or removed: the installing user's account holds the installation.
		if (delivery.kind === "installation") await routes.database.system("github: installation", (sql) => recordInstallation(sql, delivery));
		// A pull request a bot's coding run opened was merged or closed: that bot's card says so.
		if (delivery.kind === "event" && delivery.codingPull)
			await codingPullRequestClosed(routes, delivery.codingPull).catch((error: unknown) => console.error("coding card", error));
		return c.json({ ok: true, fired: delivery.kind === "event" ? await routes.routines.dispatch(delivery.event) : 0 });
	});
	app.post("/hooks/composio", async (c) => {
		const delivery = await appDelivery(
			{ id: c.req.header("webhook-id") ?? "", timestamp: c.req.header("webhook-timestamp") ?? "", signature: c.req.header("webhook-signature") ?? "", raw: await c.req.text() },
			routes.routines.appEventsSecret,
		);
		if (!delivery) return c.json({ error: "unauthorized" }, 401);
		if (delivery.kind === "none") return c.json({ ok: true, fired: 0 });
		const owner = await routes.database.system("app event: owner", (sql) => connectionOwner(sql, delivery.connectedAccount));
		if (!owner) return c.json({ ok: true, fired: 0 });
		const connectors = routes.routines.connectors(owner.accountId);
		// Routines on the app's events stop firing: the owner's inbox says so.
		if (delivery.kind === "expired" && (await connectors.appSignInExpired(owner.appId, delivery.connectedAccount)))
			await addInboxItem(routes.inbox, owner.accountId, {
				kind: "review",
				botId: "account",
				title: `Reconnect ${await connectors.appEventTitle(owner.appId)} to keep its events coming`,
				detail: "Its sign-in expired, so routines that start on its events will not run until you connect it again.",
			});
		if (delivery.kind === "disabled")
			await addInboxItem(routes.inbox, owner.accountId, {
				kind: "review",
				botId: "account",
				title: `${await connectors.appEventTitle(owner.appId, delivery.slug)} was turned off`.slice(0, 200),
				detail: "Composio stopped sending this event, so routines that start on it will not run. Save one of those routines again to turn it back on.",
			});
		if (delivery.kind !== "event") return c.json({ ok: true, fired: 0 });
		const event: TriggerEvent = {
			kind: "composio",
			routeKey: `${owner.accountId}:${owner.appId.toLowerCase()}:${delivery.slug}`,
			title: await connectors.appEventTitle(owner.appId, delivery.slug),
			text: asOutsideText(owner.appId, readableEvent(delivery.data)),
			fields: { event: delivery.slug },
		};
		// Bots preparing from this app hear that it changed; a failure here never stops its routines.
		await nudgeAppEvent(routes.nudges, owner.accountId, owner.appId.toLowerCase(), `${event.title}: ${readableEvent(delivery.data)}`.slice(0, 3_900)).catch((error: unknown) =>
			console.error("app event: preparation", error),
		);
		return c.json({ ok: true, fired: await routes.routines.dispatch(event) });
	});
	// The account's routines as a calendar feed, for a calendar app that cannot sign in: the token in the URL is the key.
	app.get("/feeds/routines/:file", async (c) => {
		const token = /^([A-Za-z0-9_-]{16,64})\.ics$/.exec(c.req.param("file"))?.[1];
		const accountId = token ? await routes.database.system("routine feed: read", (sql) => feedAccount(sql, token)) : undefined;
		if (!accountId) return c.text("Not found", 404);
		const body = await routes.database.account(accountId, async (sql) => {
			const { rows } = await sql.query<{ id: string; name: string }>("SELECT id, name FROM bots ORDER BY sort_order, created_at");
			const routines = [];
			for (const bot of rows) routines.push(...(await new RoutineStore(sql, accountId, bot.id).list()));
			return routineFeed({ routines, botNames: new Map(rows.map((bot) => [bot.id, bot.name])), origin: routes.appOrigin, now: Date.now() });
		});
		return c.body(body, 200, { "content-type": "text/calendar; charset=utf-8", "cache-control": "private, max-age=300" });
	});
	// A routine's webhook: the secret in the URL is checked against the stored hash before the body is read.
	app.post("/hooks/w/:id/:secret", async (c) => {
		const { id, secret } = c.req.param();
		if (!/^[a-z0-9_]+$/.test(id) || !/^[A-Za-z0-9_-]+$/.test(secret)) return c.json({ error: "unauthorized" }, 401);
		const event = await routes.database.system("webhook: check", async (sql) =>
			webhookEvent(sql, {
				id,
				secret,
				body: await c.req.text(),
				headers: c.req.header(),
				...(c.req.header("user-agent") ? { userAgent: c.req.header("user-agent")! } : {}),
			}),
		);
		if (!event) return c.json({ error: "unauthorized" }, 401);
		const fired = await routes.routines.dispatch(event);
		// The sender's log says why nothing ran: the routine is off, or its type or a filter left the event out.
		const ignored = fired === 0 ? await webhookIgnored(routes.database, event) : undefined;
		return c.json({ ok: true, fired, ...(ignored ? { ignored } : {}) });
	});
	// Stripe's events: the signature first; each event becomes the account's idempotent billing changes.
	app.post("/hooks/stripe", async (c) => {
		const body = await c.req.text();
		const { stripe } = routes.billingRoutes.payments;
		if (!stripe.webhookSecret || !(await verifyStripeSignature(stripe.webhookSecret, c.req.header("stripe-signature") ?? null, body)))
			return c.json({ error: "unauthorized" }, 401);
		const billing = stripeBillingFor(stripe);
		const result = await billingChanges(JSON.parse(body) as StripeEvent, {
			fee: (intent) => (billing ? billing.fee(intent) : Promise.reject(new Error("billing is not set up"))),
		});
		// A deleted account stays deleted, whatever Stripe sends late.
		if (result && !(await routes.database.system("stripe: deleted?", (sql) => isDeleted(sql, result.accountId))))
			await routes.database.account(result.accountId, (sql) => applyBilling(sql, result.accountId, result.changes));
		return c.json({ ok: true });
	});
	// The chat apps linked by a code (chat-apps.ts): each request is checked first, then its messages routed.
	const chatApps = channels.chatApps;
	app.get("/hooks/whatsapp", (c) => {
		const challenge = chatApps.whatsapp?.challenge(new URL(c.req.url).searchParams);
		return challenge === undefined ? c.json({ error: "unauthorized" }, 403) : c.text(challenge);
	});
	const chatHook = (path: string, verify: ((request: Request) => Promise<ChatAppMessage[] | undefined>) | undefined) =>
		app.post(path, async (c) => {
			const messages = verify ? await verify(c.req.raw) : undefined;
			if (messages === undefined) return c.json({ error: "unauthorized" }, 401);
			// Answered at once: the bot's reply goes out on its own once its run ends.
			await chatAppMessages(chatApps.routing, messages);
			return c.json({});
		});
	chatHook("/hooks/whatsapp", chatApps.whatsapp && ((request) => chatApps.whatsapp!.verify(request)));
	chatHook("/hooks/teams", chatApps.teams && ((request) => chatApps.teams!.verify(request)));
	chatHook("/hooks/googlechat", chatApps.googleChat && ((request) => chatApps.googleChat!.verify(request)));
	app.post("/hooks/imessage/:account/:secret", async (c) => {
		const { account, secret } = c.req.param();
		const messages = await chatApps.imessage.verify(account, secret, c.req.raw);
		if (messages === undefined) return c.json({ error: "unauthorized" }, 401);
		await chatAppMessages(chatApps.routing, messages, account);
		return c.json({});
	});
	app.post("/hooks/meetings", async (c) => {
		const meetings = channels.meetings;
		const event = meetings
			? await meetings.verify({
					id: c.req.header("webhook-id") ?? c.req.header("svix-id") ?? "",
					timestamp: c.req.header("webhook-timestamp") ?? c.req.header("svix-timestamp") ?? "",
					signature: c.req.header("webhook-signature") ?? c.req.header("svix-signature") ?? "",
					raw: await c.req.text(),
				})
			: undefined;
		if (!event) return c.json({ error: "unauthorized" }, 401);
		if (event.providerId) await meetings!.status(event);
		return c.json({ ok: true });
	});
	app.post("/hooks/email", async (c) => {
		const mail = await verifyInboundMail(c.req.raw, channels.inboundMailSecret);
		if (!mail) return c.json({ error: "unauthorized" }, 401);
		return c.json({ ok: true, delivered: await receiveMail(channels.routing, mail) });
	});
}

function redirect(c: Context, to: { location: string; cookies: string[] }, status: 302 | 303 = 302): Response {
	const headers = new Headers({ location: to.location });
	for (const value of to.cookies) headers.append("set-cookie", value);
	return new Response(null, { status, headers });
}

function mountDev(app: Hono, routes: Routes): void {
	// A session for a fresh test account.
	app.post("/__dev/session", async (c) => {
		const input = (await c.req.json().catch(() => ({}))) as { email?: string; name?: string };
		const account = await routes.database.system("dev session", (sql) =>
			createAccount(sql, { email: input.email ?? `${crypto.randomUUID()}@example.com`, name: input.name ?? "Test" }),
		);
		c.header("set-cookie", sessionCookie(await issueSession(routes.database, account.accountId)));
		return c.json({ accountId: account.accountId });
	});
	// Loads a seed world into the signed-in account.
	app.post("/__dev/seed", async (c) => {
		const principal = await readSession(routes.database, credentials(c));
		if (!principal) return c.json({ error: "unauthorized" }, 401);
		if (!routes.devSeed) return c.json({ error: "not_found" }, 404);
		try {
			return c.json(await routes.devSeed(principal.accountId, (await c.req.json()) as FakeSeed));
		} catch (error) {
			// Development only: the reason, for the test that seeded.
			return c.json({ error: "seed_failed", message: error instanceof Error ? `${error.message}
${error.stack ?? ""}` : String(error) }, 500);
		}
	});
	// That account's deletion, by id: a test may have signed out already.
	app.post("/__dev/delete", async (c) => {
		const { accountId } = (await c.req.json().catch(() => ({}))) as { accountId?: string };
		if (!accountId) return c.json({ error: "bad_request" }, 400);
		try {
			return c.json(await deleteEverything(routes, accountId));
		} catch (error) {
			return c.json({ error: "delete_failed", message: error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error) }, 500);
		}
	});
}

const ICON_TYPES = /^image\/(png|x-icon|vnd\.microsoft\.icon|gif|jpeg|webp)$/;

/**
 * A site's favicon (signed-in only, so this is no open proxy). Public addresses only, small raster images only; anything
 * else is a 404 and the link shows without an icon. Copied from the Worker's worker.ts (siteIcon).
 */
async function siteIcon(c: Context, routes: Routes, host: string): Promise<Response> {
	if (!(await readSession(routes.database, credentials(c)))) return c.json({ error: "unauthorized" }, 401);
	try {
		const response = await guardedFetch(
			`https://${host}/favicon.ico`,
			{ headers: { accept: "image/*" } },
			{ allowPrivate: [], fetch: publicOnlyFetch() },
		);
		const type = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
		const body = response.ok && ICON_TYPES.test(type) ? await response.arrayBuffer() : undefined;
		if (!body || body.byteLength > 100_000) return c.json({ error: "not_found" }, 404);
		return new Response(body, {
			headers: {
				"content-type": type,
				"cache-control": "private, max-age=86400",
				"x-content-type-options": "nosniff",
				"content-security-policy": "default-src 'none'",
			},
		});
	} catch {
		return c.json({ error: "not_found" }, 404);
	}
}

/**
 * Deletes an account (spec section 15): a tombstone first, so recovery jobs cannot recreate it; its bots stopped; then
 * its connections revoked (the integration provider, bank links, Stripe) and its computers destroyed, while their
 * credentials exist; then its stored objects; then its rows. A failure stops before anything is lost, and running the
 * deletion again finishes it.
 */
async function deleteEverything(routes: Routes, accountId: string) {
	await routes.database.system("delete: tombstone", (sql) => markDeleted(sql, accountId));
	await routes.stopBots(accountId);
	const composio = await revokeIntegrations(routes.database, routes.integration, accountId);
	const billing = await revokeBilling(routes.database, routes.billingRoutes.payments, routes.billingRoutes.finance, accountId);
	const computers = await routes.database.account(accountId, async (sql) =>
		(await sql.query<{ computer: string }>("SELECT DISTINCT computer FROM computer_meta")).rows.map((row) => row.computer),
	);
	for (const computer of computers) await routes.computerRoutes.config.provider(computer).destroy(computer);
	const objects = await deleteAccountObjects(routes.files.storage, accountId);
	const report = await routes.database.system("delete: rows", (sql) => deleteAccountRows(sql, accountId));
	return { ...report, r2Objects: objects, revoked: { ...report.revoked, composio, ...billing } };
}

/**
 * One app panel on the sandbox origin: the signed token in the path names the account and the stored body. Framed only
 * by the web app, the desktop app and the origins PANEL_ANCESTORS lists.
 */
async function servePanel(c: Context, routes: Routes): Promise<Response> {
	const match = /^\/panel\/([A-Za-z0-9_.-]{20,600})$/.exec(new URL(c.req.url).pathname);
	const claim = match && c.req.method === "GET" ? await readPanelToken(routes.sessionSecret, match[1]!) : undefined;
	const body = claim ? await routes.panels.storage.get(panelKey(claim.accountId, claim.resource)) : undefined;
	if (!body) return new Response("Not found", { status: 404, headers: { "content-type": "text/plain", "cache-control": "no-store" } });
	const chunks: Uint8Array[] = [];
	for await (const chunk of body) chunks.push(chunk);
	return panelResponse(Buffer.concat(chunks).toString("utf8"), [routes.appOrigin, routes.desktopOrigin, ...routes.panels.ancestors]);
}

/**
 * The way back from an MCP server's sign-in page. The signed-in account's own pending sign-in must hold the `state`,
 * so a link made for another account completes nothing here.
 */
async function serverSignedIn(c: Context, routes: Routes): Promise<Response> {
	const principal = await readSession(routes.database, credentials(c));
	const back = (appId: string | undefined, problem?: string) =>
		c.redirect(`${routes.appOrigin}/connectors${appId ? `/${encodeURIComponent(appId)}` : ""}${problem ? `?problem=${encodeURIComponent(problem)}` : ""}`, 302);
	if (!principal) return back(undefined, "Sign in to KnightCode Bots, then connect the app again.");
	const state = c.req.query("state");
	const code = c.req.query("code");
	if (!state || !code) return back(undefined, c.req.query("error_description") ?? c.req.query("error") ?? "The sign-in was cancelled.");
	try {
		return back(await routes.connectorRoutes.connectors(principal.accountId).finishServerSignIn(state, code, c.req.query("iss") ?? undefined));
	} catch (error) {
		return back(undefined, (error instanceof Error ? error.message : String(error)).slice(0, 200));
	}
}

/** A file of the signed-in account, served after the session check. */
/**
 * A page shared by link, for anyone holding it. The response is itself sandboxed (scripts only, an opaque origin), so
 * the page's code cannot reach this site's cookies or API even when opened directly. Copied from the Worker's
 * worker.ts (sharedPage).
 */
async function sharedPageResponse(c: Context, routes: Routes): Promise<Response> {
	const shared = await routes.database.system("shared page: read by token", (sql) => sharedPage(sql, c.req.param("token") ?? ""));
	if (!shared) return new Response("This page is not shared, or it was deleted.", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
	const { page } = shared;
	const code = page.blocks.find((block) => block.type === "html");
	const escape = (text: string) => text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);
	const html =
		code?.type === "html" ? code.html : `<h1>${escape(page.title)}</h1><pre style="white-space:pre-wrap;font-family:var(--font)">${escape(pageMarkdown(page))}</pre>`;
	const document = pageDocument({ html, data: code?.type === "html" ? code.data : undefined, scheme: "auto" }).replace("<head>", `<head><title>${escape(page.title)}</title>`);
	return new Response(document, {
		headers: {
			"content-type": "text/html; charset=utf-8",
			"content-security-policy": `sandbox allow-scripts; ${PAGE_CSP}; frame-ancestors 'none'`,
			"cache-control": "no-store",
			"referrer-policy": "no-referrer",
			"x-content-type-options": "nosniff",
		},
	});
}

async function fileContent(c: Context, routes: Routes): Promise<Response> {
	const principal = await readSession(routes.database, credentials(c));
	if (!principal) return c.json({ error: "unauthorized" }, 401);
	const file = await getFile(routes.files, principal.accountId, c.req.param("id") ?? "");
	if (!file) return c.json({ error: "not_found" }, 404);
	return new Response(file.body, {
		headers: {
			"content-type": file.ref.mime ?? "application/octet-stream",
			// Header values are bytes: an ASCII fallback, and the real name (curly quotes, any script) encoded beside it.
			"content-disposition": `attachment; filename="${file.ref.name.replace(/[^\x20-\x7e]|["\\]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(file.ref.name).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)}`,
			"x-content-type-options": "nosniff",
		},
	});
}

/** One protocol route: who is asking, then its path params and JSON body checked against its request, then its handler. */
async function api(c: Context, routes: Routes, route: Route, handler: Handler<RouteName>): Promise<Response> {
	// The cookie, the desktop main process's bearer session, or the desktop renderer's short-lived ticket.
	const ticket = /^Ticket (\S+)$/.exec(c.req.header("authorization") ?? "")?.[1];
	const principal: Principal | undefined = ticket
		? await verifyTicket(routes.sessionSecret, routes.database, ticket, "api")
		: await readSession(routes.database, credentials(c));
	if (!principal) return c.json({ error: "unauthorized" }, 401);
	// A GET has only its path params; any other route's fields are its body (a DELETE may send none).
	const text = c.req.method === "GET" ? "" : await c.req.text();
	let body: unknown = {};
	if (text !== "")
		try {
			body = JSON.parse(text);
		} catch {
			return c.json({ error: "bad_request", path: "" }, 400);
		}
	if (typeof body !== "object" || body === null || Array.isArray(body)) return c.json({ error: "bad_request", path: "" }, 400);
	let input: RouteRequest<RouteName>;
	try {
		input = parse(route.request, { ...body, ...c.req.param() }) as RouteRequest<RouteName>;
	} catch (error) {
		return c.json({ error: "bad_request", path: error instanceof ProtocolError ? error.path : "" }, 400);
	}
	try {
		return c.json(await handler(routes, principal, input));
	} catch (error) {
		if (error instanceof HttpError) return c.json({ error: error.code, message: error.message }, error.status as 400);
		// A bot the account does not own, from a handler that checks it in passing.
		if (error instanceof BotError) return c.json({ error: error.code, message: error.message }, error.status as 400);
		console.error("api", route.name, error);
		return c.json({ error: "failed" }, 500);
	}
}

/** The built web app: its files, and index.html for every other path (the app routes in the browser). */
function mountWeb(app: Hono, webRoot: string): void {
	app.use("/*", serveStatic({ root: webRoot }));
	const index = path.join(webRoot, "index.html");
	app.get("/*", async (c) => c.html(await readFile(index, "utf8")));
}

type Readiness = { ok: true } | { ok: false; reason: "database_unreachable" | "migrations_pending" };

async function readiness({ pool, expectedMigrations }: AppDependencies): Promise<Readiness> {
	try {
		await pool.query("SELECT 1");
	} catch (error) {
		console.warn("readyz: database unreachable", error instanceof Error ? error.message : error);
		return { ok: false, reason: "database_unreachable" };
	}
	return (await migrationsAtHead(pool, expectedMigrations)) ? { ok: true } : { ok: false, reason: "migrations_pending" };
}

/** What a coding run reports: its states. */
const CODING_STATES = new Set(["running", "pushed", "no_changes", "failed"]);

/**
 * The two routes a coding run on the computer calls, with its run token: POST /api/coding/credential { provider } and
 * POST /api/coding/status. A token that is not genuine, has expired, or names a run that is no longer live opens
 * nothing.
 */
function mountCodingRuns(app: Hono, deps: Routes, sessionSecret: string): void {
	const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
	const liveClaims = async (request: Request) => {
		const token = bearer(request);
		const claims = token ? await verifyRunToken(sessionSecret, token) : undefined;
		return claims && (await codingRunLive(deps.database, claims)) ? claims : undefined;
	};
	app.post("/api/coding/credential", async (c) => {
		const claims = await liveClaims(c.req.raw);
		if (!claims) return json({ error: "unauthorized" }, 401);
		const body = (await c.req.json().catch(() => undefined)) as { provider?: unknown } | undefined;
		const provider = typeof body?.provider === "string" ? body.provider : "";
		if (!claims.providers.includes(provider)) return json({ error: "forbidden" }, 403);
		try {
			const credential = await codingCredential(accountCredentials(deps.database, deps.kek, claims.accountId), provider);
			await deps.database.account(claims.accountId, (sql) =>
				recordSecurityEvent(sql, claims.accountId, { kind: "coding", text: `Handed a coding run a short-lived ${provider} sign-in`, botId: claims.botId }),
			);
			return json(credential);
		} catch (error) {
			console.error("coding credential", error);
			return json({ error: "unavailable" }, 409);
		}
	});
	app.post("/api/coding/status", async (c) => {
		const claims = await liveClaims(c.req.raw);
		if (!claims) return json({ error: "unauthorized" }, 401);
		const body = (await c.req.json().catch(() => undefined)) as { state?: unknown; summary?: unknown; error?: unknown; title?: unknown } | undefined;
		if (!body || typeof body.state !== "string" || !CODING_STATES.has(body.state)) return json({ error: "bad_request" }, 400);
		const text = (value: unknown, max: number) => (typeof value === "string" && value ? value.slice(-max) : undefined);
		const summary = text(body.summary, 8000);
		const error = text(body.error, 3000);
		const title = text(body.title, 200);
		await codingStatus(deps.codingRoutes.config, claims, {
			state: body.state as "running" | "pushed" | "no_changes" | "failed",
			...(summary ? { summary } : {}),
			...(error ? { error } : {}),
			...(title ? { title } : {}),
		});
		return json({ ok: true });
	});
}

/** Why a webhook's routine took nothing from an authenticated delivery, in words for the sender's log. */
async function webhookIgnored(database: Database, event: TriggerEvent): Promise<string | undefined> {
	const [route] = await database.system("webhook: why ignored", (sql) => routesFor(sql, "webhook", event.routeKey));
	if (!route) return undefined;
	return database.account(route.accountId, async (sql) => {
		const routine = await new RoutineStore(sql, route.accountId, route.botId).get(route.routineId);
		if (!routine) return undefined;
		if (!routine.active) return "The routine is paused or has ended.";
		if (
			event.fields.delivery &&
			(await new RoutineStore(sql, route.accountId, route.botId).ranDelivery(routine.id, event.fields.delivery))
		)
			return "This delivery already ran (a retry of it runs nothing).";
		const triggers = routine.triggers.filter(
			(trigger): trigger is Extract<typeof trigger, { kind: "webhook" }> => trigger.kind === "webhook",
		);
		const reasons = triggers.map((trigger) => webhookSkip(trigger, event)).filter(Boolean);
		return reasons.length > 0 && reasons.length === triggers.length ? `Not run: ${reasons[0]}.` : undefined;
	});
}
