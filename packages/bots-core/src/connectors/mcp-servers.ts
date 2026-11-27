// MCP servers KnightCode reaches directly (spec section 9): the curated official servers and the ones a user adds.
// Each has an address and a sign-in: none, a bearer token, a named header, or OAuth (discovery, client registration,
// PKCE, refresh). Secrets and OAuth tokens are sealed in the account's credential store and never leave this object;
// every request goes through the guarded fetch. A check connects, lists the tools and records the server's health.
// Copied from the Worker's connectors/mcp-servers.ts. Its edges changed: the object's documents became the account's
// documents in Postgres (read in the account's scope, as any process may serve the account), and every request goes
// through the guarded fetch with the transport the host gives it (Node pins each connection to a checked address).
import type { Credential, CredentialStore } from "@knightcode/ai";
import type { ServerAuth, ServerHealth } from "@knightcode/bots-protocol";
import { McpAuthRequiredError } from "@knightcode/mcp";
import {
	adaptOAuthProvider,
	authorizeMcp,
	discoverOAuthServerInfo,
	McpOAuthAuthorizationRequiredError,
	McpOAuthProvider,
	type McpOAuthState,
} from "@knightcode/mcp/oauth";
import type { Database, Sql } from "@knightcode/bots-ports";
import { readDoc, updateDoc } from "../account/docs.ts";
import { type FetchPolicy, guardedFetch, guardedFetcher } from "./guarded-fetch.ts";
import { connectMcp, type McpConnection } from "./mcp.ts";
import { parse as parseYaml } from "yaml";
import { importGraphql, introspection } from "./graphql.ts";
import { importOpenApi, type OpenApiOperation, openApiRequest } from "./openapi.ts";
import { mcpAppOf, PANEL_HTML_MAX, type ToolApp } from "./mcp-apps.ts";
import type { CallToolResult } from "@knightcode/mcp";
import { destroysByName } from "@knightcode/bots-protocol";

export interface ServerTool {
	name: string;
	description: string;
	/** Marked read-only by the server; anything else counts as a write. */
	read: boolean;
	/**
	 * A write that deletes or destroys something: the server says so (MCP's destructiveHint set to true, an OpenAPI
	 * DELETE) or its name's first verb does. It asks first even when the app's writes run on their own.
	 */
	destructive?: boolean;
	inputSchema: unknown;
	/** The panel the tool draws its result in (MCP Apps), when it has one. */
	app?: ToolApp;
	/** An OpenAPI server's tool: the operation it calls. */
	op?: OpenApiOperation;
	/** A GraphQL server's tool: the document it sends, its arguments as the variables. */
	graphql?: string;
}

/** What a server speaks: MCP (the default), HTTP described by an OpenAPI document at `url`, or GraphQL at `url`. */
export type ServerKind = "mcp" | "openapi" | "graphql";

export interface ServerConfig {
	/** An MCP server's address, or an OpenAPI server's document. */
	url: string;
	kind?: ServerKind;
	/** An OpenAPI server's API address, from its document. */
	base?: string;
	auth: ServerAuth["kind"];
	header?: string;
	clientId?: string;
	tools?: ServerTool[];
	health?: ServerHealth;
}

/** What the sealed credential `app:<id>` holds for a server. */
interface ServerSecret {
	token?: string;
	clientSecret?: string;
	oauth?: McpOAuthState;
}

export interface McpServersDeps {
	database: Database;
	accountId: string;
	credentials(): CredentialStore;
	/** Where the authorization server sends the user back. */
	redirectUrl: string;
	/** Hosts allowed to be private (development emulators only). */
	allowPrivate: string[];
	/** Servers that ship with KnightCode: their address and sign-in come from the list, not from the account. */
	builtin(id: string): { url: string; auth: ServerAuth["kind"] } | undefined;
	/** Makes each request hop (FetchPolicy.fetch): the global fetch when not given. */
	transport?: FetchPolicy["fetch"];
}

const DOC = "mcp-servers";
const PENDING = "mcp-oauth-pending";
const PENDING_TTL_MS = 15 * 60_000;
/** A check or a test answers the person waiting on it; a tool call may take longer. */
const CHECK_TIMEOUT_MS = 20_000;
/** One tool call: long enough for tools that build, search or report over much data. */
const CALL_TIMEOUT_MS = 5 * 60_000;
const TOOLS_MAX = 200;
const RESULT_MAX = 40_000;
const DOCUMENT_MAX = 5 * 1024 * 1024;
/** Header names a user may not set: they would change where or how the request goes. */
const FORBIDDEN_HEADERS = /^(host|content-length|content-type|connection|transfer-encoding|cookie|accept|mcp-.*)$/i;

/** Calls in a row that could not reach a server before it counts as down: one dropped call is not a server down. */
const UNREACHABLE_AFTER = 2;

export class SignInNeeded extends Error {
	constructor() {
		super("This server needs a sign-in.");
		this.name = "SignInNeeded";
	}
}

/** One line a person can act on, with nothing secret in it. */
export function describeFailure(error: unknown): string {
	if (
		error instanceof SignInNeeded ||
		error instanceof McpAuthRequiredError ||
		error instanceof McpOAuthAuthorizationRequiredError
	)
		return "The server refused the sign-in. Check the token, or sign in again.";
	const message = error instanceof Error ? error.message : String(error);
	if (/private address/.test(message)) return "That address is private; servers must be reachable from the internet.";
	if (/does not resolve|could not resolve/.test(message)) return "That address does not exist.";
	if (/timed? ?out/i.test(message)) return "The server did not answer in time.";
	if (/registration/i.test(message))
		return "This server does not register apps by itself. Add a client ID from its developer settings.";
	return message.slice(0, 300);
}

/** An OpenAPI document as JSON, or else as YAML (aliases capped, so a small document cannot expand into a huge one). */
function readDocument(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		try {
			return parseYaml(text, { maxAliasCount: 100 });
		} catch {
			throw new Error("The OpenAPI document is neither JSON nor YAML.");
		}
	}
}

/** The header a token or named-header sign-in sends. */
const authHeaders = (kind: ServerAuth["kind"], header: string | undefined, token: string): Record<string, string> =>
	kind === "header" && header ? { [header.trim()]: token } : { authorization: `Bearer ${token}` };

export function validateAuth(auth: ServerAuth): void {
	if ((auth.kind === "token" || auth.kind === "header") && !auth.token?.trim()) throw new Error("Enter the token.");
	if (auth.kind === "header") {
		const name = auth.header?.trim() ?? "";
		if (!/^[A-Za-z0-9-]{1,100}$/.test(name) || FORBIDDEN_HEADERS.test(name))
			throw new Error("That header name cannot be used.");
	}
}

/**
 * A server's input schema, minus regex patterns JavaScript cannot compile (servers written for other regex dialects
 * send them, and one bad pattern makes a provider refuse every request that offers the tool). Everything else stays:
 * integer types, numeric bounds and length limits all reach the model.
 */
export function cleanSchema(schema: unknown): unknown {
	if (Array.isArray(schema)) return schema.map(cleanSchema);
	if (!schema || typeof schema !== "object") return schema;
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
		if (key === "pattern" && typeof value === "string" && !compiles(value)) continue;
		if (key === "patternProperties" && value && typeof value === "object") {
			const kept = Object.fromEntries(
				Object.entries(value)
					.filter(([pattern]) => compiles(pattern))
					.map(([pattern, sub]) => [pattern, cleanSchema(sub)]),
			);
			if (Object.keys(kept).length > 0) out[key] = kept;
			continue;
		}
		out[key] = cleanSchema(value);
	}
	return out;
}

function compiles(pattern: string): boolean {
	try {
		new RegExp(pattern, "u");
		return true;
	} catch {
		return false;
	}
}

const toTools = (
	tools: {
		name: string;
		description?: string;
		inputSchema?: unknown;
		annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
		_meta?: Record<string, unknown>;
	}[],
): ServerTool[] =>
	tools.slice(0, TOOLS_MAX).map((tool) => {
		const app = mcpAppOf(tool);
		return {
			name: tool.name,
			description: (tool.description ?? "").slice(0, 1000),
			read: tool.annotations?.readOnlyHint === true,
			// Only an explicit mark counts: the protocol's default for an unmarked write is "destructive", which would
			// make every write one.
			...(tool.annotations?.readOnlyHint !== true &&
			(tool.annotations?.destructiveHint === true || destroysByName(tool.name))
				? { destructive: true }
				: {}),
			inputSchema: cleanSchema(tool.inputSchema ?? { type: "object", properties: {} }),
			...(app ? { app } : {}),
		};
	});

export class McpServers {
	readonly #deps: McpServersDeps;

	constructor(deps: McpServersDeps) {
		this.#deps = deps;
	}

	#doc<T>(work: (sql: Sql) => Promise<T>): Promise<T> {
		return this.#deps.database.account(this.#deps.accountId, work);
	}

	#stored(): Promise<Record<string, ServerConfig>> {
		return this.#doc((sql) => readDoc(sql, this.#deps.accountId, DOC, () => ({})));
	}

	/** The server's settings: a shipped server's address always comes from the shipped list. */
	async config(id: string): Promise<ServerConfig | undefined> {
		return (await this.reader())(id);
	}

	/** `config` over one read of the stored settings, for a caller that asks about many servers at once. */
	async reader(): Promise<(id: string) => ServerConfig | undefined> {
		const all = await this.#stored();
		return (id) => {
			const stored = all[id];
			const builtin = this.#deps.builtin(id);
			if (builtin) return { ...stored, url: builtin.url, auth: builtin.auth };
			return stored;
		};
	}

	async #patch(id: string, patch: Partial<ServerConfig>): Promise<void> {
		const builtin = this.#deps.builtin(id);
		await this.#doc((sql) =>
			updateDoc(
				sql,
				this.#deps.accountId,
				DOC,
				() => ({}) as Record<string, ServerConfig>,
				(servers) => {
					const current = servers[id] ?? (builtin ? { url: builtin.url, auth: builtin.auth } : undefined);
					if (current) servers[id] = { ...current, ...patch };
				},
			),
		);
	}

	policy(): FetchPolicy {
		return { allowPrivate: this.#deps.allowPrivate, ...(this.#deps.transport ? { fetch: this.#deps.transport } : {}) };
	}

	/** https only; a development emulator's own address is the one exception. */
	checkUrl(raw: string): URL {
		let url: URL;
		try {
			url = new URL(raw);
		} catch {
			throw new Error("That is not a URL.");
		}
		if (url.protocol !== "https:" && !this.#deps.allowPrivate.includes(url.host))
			throw new Error("A remote MCP server is reached over https.");
		if (url.username || url.password) throw new Error("Put the sign-in in the fields below, not in the address.");
		return url;
	}

	async #secret(id: string): Promise<ServerSecret> {
		const credential = (await this.#deps.credentials().read(`app:${id}`)) as { key?: string } | undefined;
		if (!credential?.key) return {};
		try {
			const parsed = JSON.parse(credential.key) as ServerSecret;
			if (parsed && typeof parsed === "object") return parsed;
		} catch {
			// An API key saved by the connect step is the token itself.
		}
		return { token: credential.key };
	}

	async #saveSecret(id: string, change: (secret: ServerSecret) => ServerSecret): Promise<void> {
		// Serialized per server by the store, so a refresh and a sign-in never overwrite each other.
		await this.#deps.credentials().modify(`app:${id}`, async (current) => {
			let before: ServerSecret = {};
			const key = (current as { key?: string } | undefined)?.key;
			if (key) {
				try {
					before = JSON.parse(key) as ServerSecret;
				} catch {
					before = { token: key };
				}
			}
			return { type: "api_key", key: JSON.stringify(change(before)) } as Credential;
		});
	}

	async add(id: string, url: string, auth: ServerAuth, kind: ServerKind = "mcp"): Promise<void> {
		validateAuth(auth);
		if (kind !== "mcp" && auth.kind === "oauth") throw new Error("An API signs in with a token or a header.");
		const config: ServerConfig = {
			url,
			...(kind !== "mcp" ? { kind } : {}),
			auth: auth.kind,
			...(auth.kind === "header" ? { header: auth.header!.trim() } : {}),
			...(auth.kind === "oauth" && auth.clientId?.trim() ? { clientId: auth.clientId.trim() } : {}),
		};
		await this.#doc((sql) =>
			updateDoc(
				sql,
				this.#deps.accountId,
				DOC,
				() => ({}) as Record<string, ServerConfig>,
				(servers) => {
					servers[id] = config;
				},
			),
		);
		const secret: ServerSecret = {
			...(auth.kind === "token" || auth.kind === "header" ? { token: auth.token!.trim() } : {}),
			...(auth.kind === "oauth" && auth.clientSecret?.trim() ? { clientSecret: auth.clientSecret.trim() } : {}),
		};
		if (Object.keys(secret).length > 0) await this.#saveSecret(id, () => secret);
	}

	async remove(id: string): Promise<void> {
		await this.#doc((sql) =>
			updateDoc(
				sql,
				this.#deps.accountId,
				DOC,
				() => ({}) as Record<string, ServerConfig>,
				(servers) => {
					delete servers[id];
				},
			),
		);
		await this.#deps.credentials().delete(`app:${id}`);
	}

	/** Forgets the sign-in but keeps the server (a shipped server, or a user's own they may reconnect). */
	async signOut(id: string): Promise<void> {
		// A sign-in page still open from before cannot complete: the registration it needs is deleted below.
		await this.#doc((sql) =>
			updateDoc(
				sql,
				this.#deps.accountId,
				PENDING,
				() => ({}) as Record<string, { id: string; at: number }>,
				(pending) => {
					for (const [key, value] of Object.entries(pending)) if (value.id === id) delete pending[key];
				},
			),
		);
		await this.#deps.credentials().delete(`app:${id}`);
		await this.#patch(id, { health: undefined, tools: undefined });
	}

	/** Saves a token typed in the connect step (servers that take an API key). */
	async setToken(id: string, token: string): Promise<void> {
		await this.#saveSecret(id, (secret) => ({ ...secret, token: token.trim() }));
	}

	#oauth(
		id: string,
		config: ServerConfig,
		secret: ServerSecret,
		onRedirect: (url: URL) => void = () => {},
	): McpOAuthProvider {
		return new McpOAuthProvider({
			serverUrl: config.url,
			redirectUrl: this.#deps.redirectUrl,
			clientMetadata: { client_name: "KnightCode Bots", client_uri: new URL(this.#deps.redirectUrl).origin },
			...(config.clientId
				? { clientId: config.clientId, ...(secret.clientSecret ? { clientSecret: secret.clientSecret } : {}) }
				: {}),
			store: {
				load: async () => (await this.#secret(id)).oauth,
				save: (state) => this.#saveSecret(id, (current) => ({ ...current, oauth: state })),
			},
			onRedirect,
		});
	}

	async #connection(id: string, config: ServerConfig, timeoutMs?: number): Promise<McpConnection> {
		const secret = await this.#secret(id);
		const base = { url: config.url, ...(timeoutMs ? { timeoutMs } : {}) };
		if (config.auth === "token") {
			if (!secret.token) throw new SignInNeeded();
			return { ...base, token: secret.token };
		}
		if (config.auth === "header") {
			if (!secret.token || !config.header) throw new SignInNeeded();
			return { ...base, headers: { [config.header]: secret.token } };
		}
		if (config.auth === "oauth") {
			if (!secret.oauth?.tokens) throw new SignInNeeded();
			return { ...base, authProvider: adaptOAuthProvider(this.#oauth(id, config, secret)) };
		}
		return base;
	}

	/**
	 * Starts (or completes without the user, when a refresh token still works) the OAuth sign-in. Returns the page the
	 * user must open, or nothing when the server is already authorized.
	 */
	async startSignIn(id: string): Promise<string | undefined> {
		const config = await this.config(id);
		if (!config) throw new Error(`no server ${id}`);
		let redirect: URL | undefined;
		const provider = this.#oauth(id, config, await this.#secret(id), (url) => {
			redirect = url;
		});
		const result = await authorizeMcp(provider, { serverUrl: config.url, fetch: guardedFetcher(this.policy()) });
		if (result === "AUTHORIZED" || !redirect) return undefined;
		const state = redirect.searchParams.get("state");
		if (!state) throw new Error("The server's sign-in page has no state; it cannot be completed safely.");
		const now = Date.now();
		await this.#doc((sql) =>
			updateDoc(
				sql,
				this.#deps.accountId,
				PENDING,
				() => ({}) as Record<string, { id: string; at: number }>,
				(pending) => {
					for (const [key, value] of Object.entries(pending)) if (now - value.at > PENDING_TTL_MS) delete pending[key];
					pending[state] = { id, at: now };
				},
			),
		);
		return redirect.href;
	}

	/** The redirect back from the authorization server: exchanges the code. Returns the server's id. */
	async finishSignIn(state: string, code: string, iss?: string): Promise<string> {
		// Single use, whatever happens next: read and removed under the document's row lock, so two tabs cannot both spend it.
		let pending: { id: string; at: number } | undefined;
		await this.#doc((sql) =>
			updateDoc(
				sql,
				this.#deps.accountId,
				PENDING,
				() => ({}) as Record<string, { id: string; at: number }>,
				(all) => {
					pending = all[state];
					delete all[state];
				},
			),
		);
		if (!pending || Date.now() - pending.at > PENDING_TTL_MS)
			throw new Error("This sign-in has expired. Start it again.");
		const config = await this.config(pending.id);
		if (!config) throw new Error("The server was removed.");
		const provider = this.#oauth(pending.id, config, await this.#secret(pending.id));
		await authorizeMcp(provider, {
			serverUrl: config.url,
			authorizationCode: code,
			...(iss ? { iss } : {}),
			fetch: guardedFetcher(this.policy()),
		});
		// A fresh state for the next sign-in.
		await this.#saveSecret(pending.id, (secret) => {
			if (secret.oauth) delete secret.oauth.oauthState;
			return secret;
		});
		return pending.id;
	}

	/** Connects, lists the tools and records the result. Never throws: the health says what went wrong. */
	async check(id: string): Promise<ServerHealth> {
		const config = await this.config(id);
		if (!config) throw new Error(`no server ${id}`);
		let health: ServerHealth;
		let tools: ServerTool[] | undefined;
		let base: string | undefined;
		try {
			if (config.kind === "graphql") {
				tools = await this.#graphqlTools(config.url, await this.#headers(id, config));
				health = { status: "ok", checkedAt: Date.now(), toolCount: tools.length };
				await this.#patch(id, { health, tools });
				return health;
			}
			if (config.kind === "openapi") {
				({ base, tools } = await this.#openApi(config.url, await this.#headers(id, config)));
				health = { status: "ok", checkedAt: Date.now(), toolCount: tools.length };
				await this.#patch(id, { health, tools, base });
				return health;
			}
			const client = await connectMcp(await this.#connection(id, config, CHECK_TIMEOUT_MS), this.policy());
			try {
				tools = toTools(await client.listTools());
			} finally {
				await client.close().catch(() => {});
			}
			health = { status: "ok", checkedAt: Date.now(), toolCount: tools.length };
		} catch (error) {
			const signin =
				error instanceof SignInNeeded ||
				error instanceof McpAuthRequiredError ||
				error instanceof McpOAuthAuthorizationRequiredError;
			health = { status: signin ? "signin" : "error", checkedAt: Date.now(), error: describeFailure(error) };
		}
		// A failed check keeps the last known tools: the server may be back before the bot next needs them.
		await this.#patch(id, { health, ...(tools ? { tools } : {}) });
		return health;
	}

	/** Tries an address and sign-in without saving anything. */
	async test(
		rawUrl: string,
		auth: ServerAuth,
		kind: ServerKind = "mcp",
	): Promise<{ ok: boolean; tools: string[]; needsSignIn?: boolean; error?: string }> {
		try {
			const url = this.checkUrl(rawUrl).href;
			validateAuth(auth);
			if (kind !== "mcp") {
				if (auth.kind === "oauth") throw new Error("An API signs in with a token or a header.");
				const headers = auth.kind === "none" ? {} : authHeaders(auth.kind, auth.header, auth.token!.trim());
				const tools =
					kind === "graphql" ? await this.#graphqlTools(url, headers) : (await this.#openApi(url, headers)).tools;
				return { ok: true, tools: tools.map((tool) => tool.name) };
			}
			if (auth.kind === "oauth") {
				// The sign-in itself happens after the server is added; here, that it is there and says how to sign in.
				await discoverOAuthServerInfo(url, { fetch: guardedFetcher(this.policy()) });
				return { ok: true, tools: [], needsSignIn: true };
			}
			const connection: McpConnection = {
				url,
				timeoutMs: CHECK_TIMEOUT_MS,
				...(auth.kind === "token" ? { token: auth.token!.trim() } : {}),
				...(auth.kind === "header" ? { headers: { [auth.header!.trim()]: auth.token!.trim() } } : {}),
			};
			const client = await connectMcp(connection, this.policy());
			try {
				return { ok: true, tools: (await client.listTools()).slice(0, TOOLS_MAX).map((tool) => tool.name) };
			} finally {
				await client.close().catch(() => {});
			}
		} catch (error) {
			if (error instanceof McpAuthRequiredError || error instanceof SignInNeeded)
				return {
					ok: false,
					tools: [],
					needsSignIn: true,
					error:
						auth.kind === "none"
							? "This server needs a sign-in. Choose how to sign in below."
							: "The server refused that sign-in.",
				};
			return { ok: false, tools: [], error: describeFailure(error) };
		}
	}

	/**
	 * Calls one tool and returns its text; a tool's own error comes back as `isError`. A tool with a panel also brings
	 * the server's whole result and the panel's HTML, read in the same session; a panel that cannot be read is left out.
	 */
	async call(
		id: string,
		tool: string,
		args: Record<string, unknown>,
	): Promise<{ text: string; isError: boolean; result?: CallToolResult; panel?: { html: string } }> {
		const config = await this.config(id);
		if (!config) throw new Error(`no server ${id}`);
		// Real use keeps the server's health current: a refused sign-in shows Reconnect at once, a server that cannot be
		// reached counts as down from the second call in a row, and an answer after either makes it work again.
		try {
			const answered = await this.#callOnce(id, config, tool, args);
			if (config.health && config.health.status !== "ok")
				await this.#patch(id, {
					health: {
						status: "ok",
						checkedAt: Date.now(),
						...(config.health.toolCount !== undefined ? { toolCount: config.health.toolCount } : {}),
					},
				});
			else if (config.health?.failures) await this.#patch(id, { health: { ...config.health, failures: 0 } });
			return answered;
		} catch (error) {
			const signin =
				error instanceof SignInNeeded ||
				error instanceof McpAuthRequiredError ||
				error instanceof McpOAuthAuthorizationRequiredError;
			const failures = signin ? 0 : (config.health?.failures ?? 0) + 1;
			const down = signin || failures >= UNREACHABLE_AFTER;
			await this.#patch(id, {
				health: {
					...(config.health ?? { status: "ok" as const }),
					...(down ? { status: signin ? ("signin" as const) : ("error" as const), error: describeFailure(error) } : {}),
					checkedAt: Date.now(),
					failures,
				},
			}).catch(() => {});
			throw error;
		}
	}

	async #callOnce(
		id: string,
		config: ServerConfig,
		tool: string,
		args: Record<string, unknown>,
	): Promise<{ text: string; isError: boolean; result?: CallToolResult; panel?: { html: string } }> {
		if (config.kind === "openapi") return this.#callOpenApi(id, config, tool, args);
		if (config.kind === "graphql") return this.#callGraphql(id, config, tool, args);
		// Tools that do real work (a build, a report, a search over much data) take minutes, not seconds.
		const client = await connectMcp(await this.#connection(id, config, CALL_TIMEOUT_MS), this.policy());
		try {
			const result = await client.callTool(tool, args);
			const parts = (result.content ?? []).map((block) => (block.type === "text" ? block.text : JSON.stringify(block)));
			const structured =
				result.structuredContent && parts.length === 0 ? [JSON.stringify(result.structuredContent)] : [];
			const text = [...parts, ...structured].join("\n").slice(0, RESULT_MAX) || "(no content)";
			const app = config.tools?.find((candidate) => candidate.name === tool)?.app;
			const html = app ? await this.#panelHtml(client, app.resourceUri) : undefined;
			return { text, isError: result.isError === true, ...(html !== undefined ? { result, panel: { html } } : {}) };
		} finally {
			await client.close().catch(() => {});
		}
	}

	/** The sign-in header an OpenAPI server's requests carry. */
	async #headers(id: string, config: ServerConfig): Promise<Record<string, string>> {
		if (config.auth === "none") return {};
		const secret = await this.#secret(id);
		if (!secret.token) throw new SignInNeeded();
		return authHeaders(config.auth, config.header, secret.token);
	}

	/** An OpenAPI document, fetched (same origin only, as it may carry the sign-in) and read into tools. */
	async #openApi(url: string, headers: Record<string, string>): Promise<{ base: string; tools: ServerTool[] }> {
		const response = await guardedFetch(
			url,
			{
				// A document may be served as YAML: a server that matches strictly refuses a JSON-only request with 406.
				headers: { accept: "application/json, application/yaml, text/yaml;q=0.9, */*;q=0.8", ...headers },
				signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
			},
			{ ...this.policy(), sameOrigin: true },
		);
		if (response.status === 401 || response.status === 403) throw new SignInNeeded();
		if (!response.ok) throw new Error(`The OpenAPI document answered ${response.status}.`);
		const text = await response.text();
		if (text.length > DOCUMENT_MAX) throw new Error("The OpenAPI document is larger than 5 MB.");
		const document = readDocument(text);
		const imported = importOpenApi(document, url);
		// The sign-in goes only to the document's own site: an API elsewhere would be handed the owner's key.
		if (new URL(imported.base).origin !== new URL(url).origin && Object.keys(headers).length > 0)
			throw new Error("The API is on another site than its document, so the sign-in would go elsewhere.");
		this.checkUrl(imported.base);
		return {
			base: imported.base,
			tools: imported.tools.map((tool) => ({ ...tool, inputSchema: cleanSchema(tool.inputSchema) })),
		};
	}

	/** One GraphQL request to the endpoint, same origin only; its JSON answer. */
	async #graphql(url: string, headers: Record<string, string>, body: unknown, timeoutMs: number): Promise<unknown> {
		const response = await guardedFetch(
			url,
			{
				method: "POST",
				headers: { accept: "application/json", "content-type": "application/json", ...headers },
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(timeoutMs),
			},
			{ ...this.policy(), sameOrigin: true },
		);
		if (response.status === 401 || response.status === 403) throw new SignInNeeded();
		const text = await response.text();
		if (text.length > DOCUMENT_MAX) throw new Error("The GraphQL answer is larger than 5 MB.");
		try {
			return JSON.parse(text);
		} catch {
			throw new Error(`The GraphQL server answered ${response.status} without JSON.`);
		}
	}

	/** A GraphQL endpoint's root fields as tools, read by introspection. */
	async #graphqlTools(url: string, headers: Record<string, string>): Promise<ServerTool[]> {
		const ask = (levels: number) => this.#graphql(url, headers, { query: introspection(levels) }, CHECK_TIMEOUT_MS);
		let answer = await ask(3);
		// Refused (a depth limit, most often): asked again with shallower type references.
		if (!(answer as { data?: { __schema?: unknown } })?.data?.__schema) answer = await ask(2);
		const tools = importGraphql(answer);
		return tools.map((tool) => ({ ...tool, inputSchema: cleanSchema(tool.inputSchema) }));
	}

	/** One GraphQL call: its data as text; errors in the answer are the tool's error. */
	async #callGraphql(
		id: string,
		config: ServerConfig,
		tool: string,
		args: Record<string, unknown>,
	): Promise<{ text: string; isError: boolean }> {
		const document = config.tools?.find((candidate) => candidate.name === tool)?.graphql;
		if (!document) throw new Error(`${tool} is not one of this API's fields.`);
		const answer = (await this.#graphql(
			config.url,
			await this.#headers(id, config),
			{ query: document, variables: args },
			CALL_TIMEOUT_MS,
		)) as { data?: unknown; errors?: { message?: string }[] };
		const errors = Array.isArray(answer.errors)
			? answer.errors.map((error) => error.message ?? "error").join("; ")
			: "";
		const text = (errors ? `Errors: ${errors}\n` : "") + (answer.data === undefined ? "" : JSON.stringify(answer.data));
		return { text: text.slice(0, RESULT_MAX) || "(no content)", isError: errors !== "" && answer.data == null };
	}

	/** One OpenAPI call: its answer as text; a status of 400 or more is the tool's error. */
	async #callOpenApi(
		id: string,
		config: ServerConfig,
		tool: string,
		args: Record<string, unknown>,
	): Promise<{ text: string; isError: boolean }> {
		const op = config.tools?.find((candidate) => candidate.name === tool)?.op;
		if (!op || !config.base) throw new Error(`${tool} is not one of this API's operations.`);
		const request = openApiRequest(config.base, op, args);
		const response = await guardedFetch(
			request.url,
			{
				method: request.method,
				headers: {
					accept: "application/json",
					...(request.body !== undefined ? { "content-type": "application/json" } : {}),
					...(await this.#headers(id, config)),
				},
				...(request.body !== undefined ? { body: request.body } : {}),
				signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
			},
			{ ...this.policy(), sameOrigin: true },
		);
		const text = (await response.text()).slice(0, RESULT_MAX) || "(no content)";
		return { text: response.ok ? text : `HTTP ${response.status}: ${text}`, isError: !response.ok };
	}

	/** The HTML of a `ui://` resource (MCP Apps' `text/html;profile=mcp-app`), or undefined when it is not one. */
	async #panelHtml(client: Awaited<ReturnType<typeof connectMcp>>, uri: string): Promise<string | undefined> {
		try {
			const read = await client.readResource(uri);
			const content = read.contents.find((item) => item.uri === uri) ?? read.contents[0];
			if (!content || !("text" in content) || !content.mimeType?.startsWith("text/html")) return undefined;
			return content.text.length <= PANEL_HTML_MAX ? content.text : undefined;
		} catch (error) {
			console.error("MCP app resource", error);
			return undefined;
		}
	}
}
