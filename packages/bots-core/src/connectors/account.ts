// The account's connectors (spec section 9): the catalog an account sees (curated servers, indexed plugins, the
// integration provider's apps, its own servers) with its connections; connecting an app (the provider's sign-in page,
// an API key, or a server's own sign-in), disconnecting it with its connections revoked at the provider, and the MCP
// servers a bot reaches through the account. Copied from the Worker's UserObject (catalog, connectApp, disconnectApp,
// updateConnection, addCustomServer, removeCustomServer, mcpTools, mcpPermission, mcpPanelMayCall, mcpCall and their
// helpers). Its edges changed: the object's documents became the account's documents in Postgres, D1's
// composio_accounts became `integration_accounts`, and the object's in-memory caches of the provider's catalog became
// one stored copy (`integration-catalog`, refreshed after ten minutes) that every process reads. Also an app's skills
// and a plugin's own skills and helper presets on connect (the skills library), and the provider's registrations of
// the app events routines listen for (`syncAppTriggers`).
import type { CatalogEntry, ServerAuth, SecurityEvent, SkillFileUpload } from "@knightcode/bots-protocol";
import type { CredentialStore } from "@knightcode/ai";
import type { Database, IntegrationProvider, ObjectStorage, Sql } from "@knightcode/bots-ports";
import { markOnboarding } from "../account/account.ts";
import { isDeleted } from "../auth/accounts.ts";
import { recordSecurityEvent } from "../account/audit.ts";
import { readDoc, updateDoc, writeDoc } from "../account/docs.ts";
import {
	appKey,
	appSkills,
	type CatalogSource,
	CURATED,
	curatedEntries,
	featuredFirst,
	mergeCatalog,
	sourceOf,
} from "./catalog.ts";
import { type FetchPolicy, guardedFetch } from "./guarded-fetch.ts";
import { REGISTRY_QUERY, type RegistryServer, registrySearchUrl, registryServers } from "./registry.ts";
import { capped, panelKey, panelResource } from "./mcp-apps.ts";
import { McpServers, type ServerKind, type ServerTool } from "./mcp-servers.ts";
import { DEFAULT_PERMISSIONS, permissionFor } from "./permissions.ts";
import { fetchPluginPart, fetchPluginSkillFiles, pluginEntries, pluginParts } from "./plugin-index.ts";
import { SkillLibrary } from "../skills/library.ts";
import { giveAppToBots } from "../bots/bots.ts";

/** One app's connection as the account keeps it. */
export interface Connection {
	status: "connected" | "reconnect";
	connectedAt: number;
	usageNote?: string;
	permissions?: CatalogEntry["permissions"];
}

/** What the account's connectors run on. */
export interface ConnectorsConfig {
	database: Database;
	/** Panel bodies, beside the account's files. */
	storage: ObjectStorage;
	/** The integration provider (Composio); undefined when none is set up, and its apps are not offered. */
	integration?: IntegrationProvider;
	/** The site's own origin: where the provider's sign-in and a server's OAuth send the owner back. */
	appOrigin: string;
	/** Hosts allowed to be private (development emulators only). */
	allowPrivate: readonly string[];
	/** Makes each connector request hop; see FetchPolicy.fetch. */
	transport?: FetchPolicy["fetch"];
	/**
	 * Revokes the provider did not answer are tried again later (the Worker's revoke-pending flag and alarm): the worker
	 * runs `revokeLeftovers` for the account until it goes through.
	 */
	retryRevokes?(accountId: string): Promise<void>;
	/**
	 * App events the provider did not register or remove are tried again later (the Worker's app-triggers-pending flag
	 * and alarm): the worker runs `syncAppTriggers` for the account until it goes through.
	 */
	retryAppTriggers?(accountId: string): Promise<void>;
	/** An app's sign-in completed (learning the owner's writing style when Gmail connects). Must not throw. */
	onConnected?(accountId: string, appId: string): void;
}

const CONNECTIONS = "connections";
/** What the main account is called until the owner names it. */
export const MAIN_LABEL = "Main";
/** At most this many accounts per app, the main one included. */
const APP_ACCOUNTS_MAX = 5;
/** The provider's states of a connection whose sign-in ended. */
const ENDED_STATES = new Set(["EXPIRED", "FAILED", "INACTIVE"]);

/** One account of an app. */
export interface AppAccount {
	/** The provider's connection id. */
	id: string;
	label: string;
	main: boolean;
	status: "connected" | "pending" | "reconnect";
}
const CUSTOM = "custom-servers";
const CATALOG_CACHE = "integration-catalog";
/** The provider's whole catalog is refreshed this often; a stale copy answers meanwhile. */
const CATALOG_TTL_MS = 10 * 60_000;
const CUSTOM_MAX = 50;

/** The account's connectors over `config`. */
export class AccountConnectors {
	readonly #config: ConnectorsConfig;
	readonly #accountId: string;
	readonly #credentials: () => CredentialStore;
	#servers?: McpServers;

	constructor(config: ConnectorsConfig, accountId: string, credentials: () => CredentialStore) {
		this.#config = config;
		this.#accountId = accountId;
		this.#credentials = credentials;
	}

	#scope<T>(work: (sql: Sql) => Promise<T>): Promise<T> {
		return this.#config.database.account(this.#accountId, work);
	}

	/** The MCP servers this account reaches directly: the shipped ones and its own. */
	servers(): McpServers {
		this.#servers ??= new McpServers({
			database: this.#config.database,
			accountId: this.#accountId,
			credentials: this.#credentials,
			redirectUrl: `${this.#config.appOrigin}/api/mcp/callback`,
			allowPrivate: [...this.#config.allowPrivate],
			builtin: (id) => {
				const server = CURATED.find((curated) => curated.id === id);
				return server
					? { url: server.url, auth: server.auth === "oauth" ? "oauth" : server.auth === "api_key" ? "token" : "none" }
					: undefined;
			},
			...(this.#config.transport ? { transport: this.#config.transport } : {}),
		});
		return this.#servers;
	}

	/** The account's connections, by app. */
	connections(): Promise<Record<string, Connection>> {
		return this.#scope((sql) => readDoc(sql, this.#accountId, CONNECTIONS, () => ({}) as Record<string, Connection>));
	}

	async #log(kind: SecurityEvent["kind"], text: string): Promise<void> {
		// The log never stops the action it describes.
		await this.#scope((sql) => recordSecurityEvent(sql, this.#accountId, { kind, text })).catch((error: unknown) =>
			console.error("security log", error),
		);
	}

	/**
	 * The provider's apps from the stored copy; a copy older than ten minutes is refreshed (behind the caller when one
	 * exists, since every bot asks for its apps while opening). The catalog works without them when the provider is down.
	 */
	async #integrationEntries(): Promise<CatalogEntry[]> {
		const provider = this.#config.integration;
		if (!provider) return [];
		const cached = await this.#config.database.system("integration catalog: read", (sql) =>
			readGlobal<{ at: number; entries: CatalogEntry[] }>(sql, CATALOG_CACHE),
		);
		if (cached && Date.now() - cached.at < CATALOG_TTL_MS) return cached.entries;
		const fetched = refreshCatalog(this.#config.database, provider);
		if (!cached) return fetched;
		void fetched.catch(() => undefined);
		return cached.entries;
	}

	async #sources(): Promise<CatalogSource[]> {
		const plugins = await this.#scope((sql) => pluginEntries(sql)).catch(() => [] as CatalogEntry[]);
		return [
			{ kind: "curated", entries: curatedEntries() },
			{ kind: "plugins", entries: plugins },
			{ kind: "composio", entries: await this.#integrationEntries() },
		];
	}

	/** The catalog (every source, the account's own servers) with this account's connections. */
	async catalog(
		filter: { q?: string; category?: CatalogEntry["category"]; ids?: readonly string[] } = {},
	): Promise<CatalogEntry[]> {
		const custom = await this.#scope((sql) => readDoc(sql, this.#accountId, CUSTOM, () => [] as CatalogEntry[]));
		// One entry per app: a server added by hand never duplicates an app a source already offers. Apps without skills
		// of their own get the ones KnightCode writes for the most used apps (spec section 9). A bot asking for its few
		// apps gets only those: the whole catalog is over a thousand entries.
		const only = filter.ids && new Set(filter.ids.map(appKey));
		const sources = (await this.#sources()).map((source) =>
			only ? { ...source, entries: source.entries.filter((entry) => only.has(appKey(entry.id))) } : source,
		);
		const sourced = mergeCatalog(sources).map((entry) =>
			entry.skills.length > 0 ? entry : { ...entry, skills: appSkills(entry.id) },
		);
		const known = new Set(sourced.map((entry) => entry.id));
		const merged = featuredFirst([...sourced, ...custom.filter((entry) => !known.has(entry.id))]);
		let connections = await this.connections();
		const provider = this.#config.integration;
		if (provider && Object.values(connections).some((connection) => connection.status === "reconnect")) {
			// Only the latest attempt for each app can complete its current sign-in.
			for (const row of await this.#scope((sql) => latestIntegrationAccounts(sql))) {
				if (connections[row.app_id]?.status !== "reconnect") continue;
				if ((await provider.connectionStatus(row.connected_account_id).catch(() => "")) !== "ACTIVE") continue;
				await this.#scope(async (sql) => {
					await updateDoc(
						sql,
						this.#accountId,
						CONNECTIONS,
						() => ({}) as Record<string, Connection>,
						(current) => {
							if (current[row.app_id]) current[row.app_id] = { ...current[row.app_id]!, status: "connected" };
						},
					);
					await markOnboarding(sql, this.#accountId, "app");
					// Every bot uses the account's apps, except one the owner switched it off for.
					await giveAppToBots(sql, this.#accountId, row.app_id);
				});
				// The sign-in completed: events routines already listen for on this app are registered on it.
				void this.syncAppTriggers();
				// Earlier attempts for the app, finished or abandoned, are superseded: revoked so their tokens do not linger.
				void this.#revokeSuperseded(row.app_id, row.connected_account_id).catch((error: unknown) =>
					console.error("revoke superseded", error),
				);
				this.#config.onConnected?.(this.#accountId, row.app_id);
			}
			connections = await this.connections();
		}
		const needle = filter.q?.toLowerCase();
		const ownIds = new Set(custom.map((entry) => entry.id));
		// Apps with more than their main account, or a named main one, list their accounts (from the rows alone).
		const accountsOf = await this.#scope(async (sql) => {
			const { rows } = await sql.query<{
				id: string;
				app_id: string;
				extra: boolean;
				label: string | null;
				status: AppAccount["status"];
			}>("SELECT connected_account_id AS id, app_id, extra, label, status FROM integration_accounts ORDER BY seq");
			const byApp = new Map<string, typeof rows>();
			for (const row of rows) byApp.set(row.app_id, [...(byApp.get(row.app_id) ?? []), row]);
			return (appId: string, connected: boolean): AppAccount[] | undefined => {
				const held = byApp.get(appId) ?? [];
				const main = held.filter((row) => !row.extra).at(-1);
				const extras = held.filter((row) => row.extra);
				if (!main || (extras.length === 0 && !main.label)) return undefined;
				return [
					{ id: main.id, label: main.label ?? MAIN_LABEL, main: true, status: connected ? "connected" : "reconnect" },
					...extras.map((row) => ({
						id: row.id,
						label: row.label ?? "Another account",
						main: false,
						status: row.status,
					})),
				];
			};
		});
		// One read for the whole catalog: it has well over a thousand entries.
		const serverOf = await this.servers().reader();
		return merged
			.filter(
				(entry) =>
					(filter.ids === undefined || filter.ids.includes(entry.id)) &&
					(filter.category === undefined || entry.category === filter.category) &&
					(!needle || `${entry.name} ${entry.maker} ${entry.description}`.toLowerCase().includes(needle)),
			)
			.map((entry) => {
				// A server KnightCode reaches itself: its health and tools, and for the user's own, its address.
				const server = serverOf(entry.id);
				const direct = server
					? {
							...(ownIds.has(entry.id) ? { custom: true, url: server.url } : {}),
							...(server.health ? { health: server.health } : {}),
							...(server.tools
								? {
										tools: server.tools.map(({ name, description, read, destructive }) => ({
											name,
											description: description.slice(0, 200),
											read,
											...(destructive ? { destructive } : {}),
										})),
									}
								: {}),
						}
					: {};
				const connection = connections[entry.id];
				if (!connection) return { ...entry, ...direct };
				const { connectedAt, usageNote, permissions } = connection;
				// A server that now refuses the sign-in shows as needing one.
				const status =
					connection.status === "connected" && server?.health?.status === "signin" ? "reconnect" : connection.status;
				const accounts = accountsOf(entry.id, status === "connected");
				return {
					...entry,
					...direct,
					connection: { status, connectedAt },
					...(accounts ? { accounts } : {}),
					...(usageNote ? { usageNote } : {}),
					...(permissions ? { permissions } : {}),
				};
			});
	}

	async #entry(appId: string): Promise<CatalogEntry | undefined> {
		return (await this.catalog({ ids: [appId] }))[0];
	}

	/** Connects an app: the provider's sign-in page (returned), the owner's API key, or a server's own sign-in. */
	async connectApp(
		appId: string,
		options: { skills: boolean; apiKey?: string },
	): Promise<{ entry: CatalogEntry; authorizeUrl?: string }> {
		const entry = await this.#entry(appId);
		if (!entry) throw new Error(`no app ${appId}`);
		const source = sourceOf(await this.#sources(), appId);
		// A server KnightCode reaches itself (a shipped one, or the user's own): signed in and checked here.
		const server = source === "composio" ? undefined : await this.servers().config(appId);
		if (server) {
			const connected = await this.#connectServer(appId, server.auth, options);
			await this.#addAppSkills(connected.entry, options.skills);
			return connected;
		}
		// A provider-backed app: the user signs in on the provider's page, or gives the app's API key when it runs no
		// sign-in for it. Either way the provider holds the credential (spec section 9), so the key is not kept here.
		let authorizeUrl: string | undefined;
		const provider = source === "composio" ? this.#config.integration : undefined;
		if (options.apiKey && !provider)
			await this.#credentials().modify(`app:${appId}`, async () => ({ type: "api_key", key: options.apiKey! }));
		if (provider) {
			if (entry.auth === "api_key" && !options.apiKey) throw new Error(`${entry.name} needs an API key.`);
			const started: { connectionId: string; redirectUrl?: string } =
				entry.auth === "api_key"
					? await provider.connectWithKey(appId, this.#accountId, options.apiKey!)
					: await provider.connect(
							appId,
							this.#accountId,
							`${this.#config.appOrigin}/connectors/${encodeURIComponent(appId)}`,
						);
			await this.#scope((sql) =>
				sql.query(
					"INSERT INTO integration_accounts (connected_account_id, account_id, app_id) VALUES ($1, $2, $3) ON CONFLICT (connected_account_id) DO UPDATE SET app_id = excluded.app_id",
					[started.connectionId, this.#accountId, appId],
				),
			);
			authorizeUrl = started.redirectUrl;
		}
		await this.#scope(async (sql) => {
			await updateDoc(
				sql,
				this.#accountId,
				CONNECTIONS,
				() => ({}) as Record<string, Connection>,
				(connections) => {
					connections[appId] = {
						...connections[appId],
						status: authorizeUrl ? "reconnect" : "connected",
						connectedAt: Date.now(),
					};
				},
			);
			if (!authorizeUrl) await markOnboarding(sql, this.#accountId, "app");
		});
		// A plugin brings its own commands, skills and helper presets; other apps get the skills written for them.
		if (!(source === "plugins" && options.skills && (await this.#addPluginParts(appId))))
			await this.#addAppSkills(entry, options.skills);
		return { entry: (await this.#entry(appId))!, ...(authorizeUrl ? { authorizeUrl } : {}) };
	}

	async #setConnection(appId: string, status: "connected" | "reconnect"): Promise<void> {
		const first = status === "connected" && (await this.connections())[appId]?.status !== "connected";
		if (first) await this.#log("app", `Connected ${await this.#appName(appId)}`);
		await this.#scope(async (sql) => {
			await updateDoc(
				sql,
				this.#accountId,
				CONNECTIONS,
				() => ({}) as Record<string, Connection>,
				(connections) => {
					connections[appId] = {
						...connections[appId],
						status,
						connectedAt: connections[appId]?.connectedAt ?? Date.now(),
					};
				},
			);
			if (status === "connected") await markOnboarding(sql, this.#accountId, "app");
			// Every bot uses the account's apps, except one the owner switched it off for.
			if (first) await giveAppToBots(sql, this.#accountId, appId);
		});
		if (first) this.#config.onConnected?.(this.#accountId, appId);
	}

	/** An app's name for the security log, without a network call: a shipped server's, the owner's own, else its id. */
	async #appName(appId: string): Promise<string> {
		const custom = await this.#scope((sql) => readDoc(sql, this.#accountId, CUSTOM, () => [] as CatalogEntry[]));
		return (
			CURATED.find((server) => server.id === appId)?.name ?? custom.find((entry) => entry.id === appId)?.name ?? appId
		);
	}

	/**
	 * Connects a server KnightCode reaches itself. OAuth returns the sign-in page (the connection waits as "reconnect"
	 * until the user comes back); a token or no sign-in is checked now, and a server that does not answer is not
	 * connected.
	 */
	async #connectServer(
		appId: string,
		auth: ServerAuth["kind"],
		options: { skills: boolean; apiKey?: string },
	): Promise<{ entry: CatalogEntry; authorizeUrl?: string }> {
		const servers = this.servers();
		if (options.apiKey) await servers.setToken(appId, options.apiKey);
		const authorizeUrl = auth === "oauth" ? await servers.startSignIn(appId) : undefined;
		if (authorizeUrl) await this.#setConnection(appId, "reconnect");
		else {
			const health = await servers.check(appId);
			if (health.status !== "ok") throw new Error(health.error ?? "The server did not answer.");
			await this.#setConnection(appId, "connected");
		}
		return { entry: (await this.#entry(appId))!, ...(authorizeUrl ? { authorizeUrl } : {}) };
	}

	/** The redirect back from a server's sign-in page: the id of the server now connected. */
	async finishServerSignIn(state: string, code: string, iss?: string): Promise<string> {
		const appId = await this.servers().finishSignIn(state, code, iss);
		await this.servers().check(appId);
		await this.#setConnection(appId, "connected");
		return appId;
	}

	/** Servers the public MCP registry lists for `query`, through the guarded fetch. */
	async searchRegistry(query: string): Promise<RegistryServer[]> {
		const words = query.trim();
		if (words.length < REGISTRY_QUERY.min || words.length > REGISTRY_QUERY.max)
			throw new Error(`Search with ${REGISTRY_QUERY.min} to ${REGISTRY_QUERY.max} characters.`);
		const response = await guardedFetch(
			registrySearchUrl(words),
			{ headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) },
			this.servers().policy(),
		);
		if (!response.ok) throw new Error(`The MCP registry answered ${response.status}.`);
		return registryServers(await response.json());
	}

	testServer(
		url: string,
		auth: ServerAuth,
		kind: ServerKind = "mcp",
	): Promise<{ ok: boolean; tools: string[]; needsSignIn?: boolean; error?: string }> {
		return this.servers().test(url, auth, kind);
	}

	async checkConnection(appId: string): Promise<CatalogEntry> {
		if (!(await this.servers().config(appId))) throw new Error("This app is checked by its provider.");
		await this.servers().check(appId);
		return (await this.#entry(appId))!;
	}

	async removeCustomServer(appId: string): Promise<void> {
		const custom = await this.#scope((sql) => readDoc(sql, this.#accountId, CUSTOM, () => [] as CatalogEntry[]));
		if (!custom.some((entry) => entry.id === appId)) throw new Error("Only your own servers can be removed.");
		await this.#log("app", `Removed your server ${await this.#appName(appId)}`);
		await this.disconnectApp(appId);
		await this.servers().remove(appId);
		await this.#scope((sql) =>
			updateDoc(
				sql,
				this.#accountId,
				CUSTOM,
				() => [] as CatalogEntry[],
				(list) => list.filter((entry) => entry.id !== appId),
			),
		);
	}

	/**
	 * Disconnects an app here at once, and revokes its provider connections there. When the provider does not answer,
	 * what it still holds stays listed in `integration_accounts` and `retryRevokes` (the worker's job) tries again.
	 */
	async disconnectApp(appId: string): Promise<{ revoked: boolean }> {
		if ((await this.connections())[appId]) await this.#log("app", `Disconnected ${await this.#appName(appId)}`);
		await this.#scope((sql) =>
			updateDoc(
				sql,
				this.#accountId,
				CONNECTIONS,
				() => ({}) as Record<string, Connection>,
				(connections) => {
					delete connections[appId];
				},
			),
		);
		// Its events are removed from the provider first, while the connection they hang on still exists.
		await this.syncAppTriggers();
		const revoked = await this.revokeLeftovers();
		if (!revoked) await this.#config.retryRevokes?.(this.#accountId);
		if (await this.servers().config(appId)) await this.servers().signOut(appId);
		else await this.#credentials().delete(`app:${appId}`);
		// What a plugin brought goes with it: its commands and skills, and its helper presets.
		await this.#scope(async (sql) => {
			const plugin = await pluginParts(sql, appId);
			const library = new SkillLibrary(sql, this.#accountId);
			if (plugin?.parts.length)
				for (const skill of await library.list({ scope: "app" }))
					if (skill.appId === appId) await library.delete(skill.id);
			await updateDoc(
				sql,
				this.#accountId,
				HELPER_PRESETS,
				() => [] as HelperPreset[],
				(presets) => presets.filter((preset) => preset.appId !== appId),
			);
		});
		return { revoked };
	}

	/**
	 * Revokes the provider connections whose app is no longer connected here (a connecting or connected app keeps its
	 * own). False when the provider refused or did not answer for any of them: those stay listed for the next try.
	 */
	async revokeLeftovers(): Promise<boolean> {
		const provider = this.#config.integration;
		if (!provider) return true;
		const connections = await this.connections();
		const held = await this.#scope((sql) =>
			sql.query<{ id: string; app_id: string }>("SELECT connected_account_id AS id, app_id FROM integration_accounts"),
		);
		let clean = true;
		for (const { id, app_id } of held.rows) {
			if (connections[app_id]) continue;
			if (await provider.deleteConnection(id).catch(() => false))
				await this.#scope((sql) => sql.query("DELETE FROM integration_accounts WHERE connected_account_id = $1", [id]));
			else clean = false;
		}
		return clean;
	}

	/** Revokes an app's provider connections other than `keep`; one the provider refuses stays listed. */
	async #revokeSuperseded(appId: string, keep: string): Promise<void> {
		const provider = this.#config.integration;
		if (!provider) return;
		const older = await this.#scope((sql) =>
			sql.query<{ id: string }>(
				"SELECT connected_account_id AS id FROM integration_accounts WHERE app_id = $1 AND connected_account_id <> $2 AND NOT extra",
				[appId, keep],
			),
		);
		for (const { id } of older.rows)
			if (await provider.deleteConnection(id).catch(() => false))
				await this.#scope((sql) => sql.query("DELETE FROM integration_accounts WHERE connected_account_id = $1", [id]));
	}

	async updateConnection(
		appId: string,
		patch: { usageNote?: string; permissions?: CatalogEntry["permissions"]; name?: string },
	): Promise<CatalogEntry> {
		// Only a server the owner added can be renamed; its id stays, so its bots' tool names do too.
		const name = patch.name?.trim().slice(0, 60);
		if (patch.name !== undefined) {
			if (!name) throw new Error("A server needs a name.");
			await this.#scope((sql) =>
				updateDoc(
					sql,
					this.#accountId,
					CUSTOM,
					() => [] as CatalogEntry[],
					(custom) => {
						const own = custom.find((entry) => entry.id === appId);
						if (!own) throw new Error("Only a server you added yourself can be renamed.");
						own.name = name;
					},
				),
			);
		}
		if (patch.usageNote === undefined && patch.permissions === undefined) return (await this.#entry(appId))!;
		await this.#scope((sql) =>
			updateDoc(
				sql,
				this.#accountId,
				CONNECTIONS,
				() => ({}) as Record<string, Connection>,
				(connections) => {
					const current = connections[appId];
					if (!current) throw new Error(`${appId} is not connected`);
					connections[appId] = {
						...current,
						...(patch.usageNote !== undefined ? { usageNote: patch.usageNote } : {}),
						...(patch.permissions ? { permissions: patch.permissions } : {}),
					};
				},
			),
		);
		return (await this.#entry(appId))!;
	}

	/** Adds the user's own MCP server. A token or open server is checked and connected now; OAuth connects next. */
	async addCustomServer(
		name: string,
		rawUrl: string,
		auth: ServerAuth = { kind: "none" },
		kind: ServerKind = "mcp",
	): Promise<CatalogEntry> {
		const servers = this.servers();
		const url = servers.checkUrl(rawUrl).href;
		const custom = await this.#scope((sql) => readDoc(sql, this.#accountId, CUSTOM, () => [] as CatalogEntry[]));
		if (custom.length >= CUSTOM_MAX) throw new Error(`You can add up to ${CUSTOM_MAX} servers. Remove one first.`);
		const base =
			name
				.toLowerCase()
				.replace(/[^a-z0-9]+/g, "-")
				.replace(/^-|-$/g, "") || "server";
		const existing = new Set((await this.catalog()).map((entry) => entry.id));
		let id = base;
		for (let n = 2; existing.has(id); n++) id = `${base}-${n}`;
		const entry: CatalogEntry = {
			id,
			name: name.trim().slice(0, 60),
			maker: new URL(url).host,
			category: "developer",
			icon: "",
			description:
				kind === "openapi"
					? "Your own API, from its OpenAPI document."
					: kind === "graphql"
						? "Your own GraphQL API."
						: "Your own MCP server.",
			auth: auth.kind === "oauth" ? "oauth" : auth.kind === "none" ? "none" : "api_key",
			skills: [],
			permissions: DEFAULT_PERMISSIONS,
		};
		await servers.add(id, url, auth, kind);
		if (auth.kind !== "oauth") {
			const health = await servers.check(id);
			if (health.status !== "ok") {
				await servers.remove(id);
				throw new Error(health.error ?? "The server did not answer.");
			}
		}
		// Logged once it is kept: a server that failed its check was never added.
		await this.#log("app", `Added your server ${name.trim().slice(0, 60)} (${new URL(url).host})`);
		await this.#scope((sql) =>
			updateDoc(
				sql,
				this.#accountId,
				CUSTOM,
				() => [] as CatalogEntry[],
				(list) => [...list, entry],
			),
		);
		if (auth.kind !== "oauth") await this.#setConnection(id, "connected");
		return (await this.#entry(id))!;
	}

	/** For the account's bots: the directly reached servers among `appIds` that are connected, with their tools. */
	async mcpTools(
		appIds: readonly string[],
	): Promise<{ appId: string; name: string; usageNote?: string; tools: ServerTool[] }[]> {
		const connections = await this.connections();
		const configOf = await this.servers().reader();
		const wanted = appIds.filter((id) => connections[id]?.status === "connected" && configOf(id));
		if (wanted.length === 0) return [];
		const catalog = await this.catalog({ ids: wanted });
		const out = [];
		for (const appId of wanted) {
			let config = configOf(appId)!;
			// Never listed yet: list now. Listed a while ago: use what is known and refresh behind the bot.
			if (!config.tools) {
				await this.servers().check(appId);
				config = (await this.servers().config(appId))!;
			} else if (Date.now() - (config.health?.checkedAt ?? 0) > 6 * 60 * 60_000)
				void this.servers()
					.check(appId)
					.catch((error: unknown) => console.error("server check", error));
			const entry = catalog.find((candidate) => candidate.id === appId);
			if (!entry || !config.tools) continue;
			out.push({
				appId,
				name: entry.name,
				...(connections[appId]?.usageNote ? { usageNote: connections[appId]!.usageNote } : {}),
				tools: config.tools,
			});
		}
		return out;
	}

	/** What the owner's permissions say about `tool` of a directly reached server; undefined when `appId` is not one. */
	async mcpPermission(appId: string, tool: string): Promise<"auto" | "approval" | "blocked" | undefined> {
		const config = await this.servers().config(appId);
		const connection = (await this.connections())[appId];
		if (!config || connection?.status !== "connected") return undefined;
		const known = config.tools?.find((candidate) => candidate.name === tool);
		if (!known) return "blocked";
		return permissionFor(connection.permissions ?? DEFAULT_PERMISSIONS, {
			name: tool,
			annotations: { readOnlyHint: known.read, destructiveHint: known.destructive === true },
		});
	}

	/** False when the server's tool is meant for the model only (MCP Apps `visibility`), so a panel may not call it. */
	async mcpPanelMayCall(appId: string, tool: string): Promise<boolean> {
		const known = (await this.servers().config(appId))?.tools?.find((candidate) => candidate.name === tool);
		return known !== undefined && (known.app?.visibility ?? ["model", "app"]).includes("app");
	}

	/**
	 * Calls a server's tool for a bot, rechecking the owner's permissions at the moment of the call. A tool with a panel
	 * also returns the panel: its HTML is stored once per distinct body, and the card carries its name.
	 */
	async mcpCall(
		appId: string,
		tool: string,
		args: Record<string, unknown>,
		approval: "approved" | "automatic",
	): Promise<{ text: string; isError: boolean; panel?: { resource: string; input?: string; result?: string } }> {
		const permission = await this.mcpPermission(appId, tool);
		if (permission === undefined) throw new Error(`${appId} needs to be connected first.`);
		if (permission === "blocked") throw new Error(`${tool} is blocked in this app's permissions.`);
		if (permission === "approval" && approval !== "approved")
			throw new Error("This app tool needs the owner's approval.");
		// The call records the server's health itself: a refused sign-in shows Reconnect at once, and a server that cannot
		// be reached counts as down from its second miss in a row, not from one dropped call.
		const { text, isError, result, panel } = await this.servers().call(appId, tool, args);
		if (!panel) return { text, isError };
		const resource = await panelResource(panel.html);
		const key = panelKey(this.#accountId, resource);
		if (!(await this.#config.storage.has(key)))
			await this.#config.storage.put(key, new TextEncoder().encode(panel.html));
		const input = capped(args);
		const output = capped(result);
		return {
			text,
			isError,
			panel: {
				resource,
				...(input !== undefined ? { input } : {}),
				...(output !== undefined ? { result: output } : {}),
			},
		};
	}

	/** The newest main provider connection of `appId`, which a tool call runs with unless it names another account. */
	latestConnection(appId: string): Promise<string | undefined> {
		return this.#scope(async (sql) => {
			const { rows } = await sql.query<{ id: string }>(
				"SELECT connected_account_id AS id FROM integration_accounts WHERE app_id = $1 AND NOT extra ORDER BY seq DESC LIMIT 1",
				[appId],
			);
			return rows[0]?.id;
		});
	}

	// ─── Several accounts of one app ────────────────────────────────────────────

	/**
	 * The app's accounts: its main one first (the newest connection that is not extra), then the extra ones the owner
	 * added beside it, oldest first. Empty for an app not connected through the provider. An extra account still signing
	 * in is asked about, and marked connected once its sign-in completed.
	 */
	async appAccounts(appId: string): Promise<AppAccount[]> {
		return (await this.refreshAppAccounts(appId)).accounts;
	}

	/** The app's accounts, and whether one of them finished or lost its sign-in just now (its bots' tools change). */
	async refreshAppAccounts(appId: string): Promise<{ accounts: AppAccount[]; changed: boolean }> {
		let changed = false;
		const rows = await this.#scope(
			async (sql) =>
				(
					await sql.query<{ id: string; extra: boolean; label: string | null; status: AppAccount["status"] }>(
						"SELECT connected_account_id AS id, extra, label, status FROM integration_accounts WHERE app_id = $1 ORDER BY seq",
						[appId],
					)
				).rows,
		);
		const main = rows.filter((row) => !row.extra).at(-1);
		if (!main) return { accounts: [], changed };
		const status = (await this.connections())[appId]?.status;
		const accounts: AppAccount[] = [
			{
				id: main.id,
				label: main.label ?? MAIN_LABEL,
				main: true,
				status: status === "connected" ? "connected" : "reconnect",
			},
		];
		const provider = this.#config.integration;
		for (const row of rows.filter((one) => one.extra)) {
			let state = row.status;
			if (state === "pending" && provider) {
				const now = await provider.connectionStatus(row.id).catch(() => "");
				if (now === "ACTIVE" || ENDED_STATES.has(now)) {
					state = now === "ACTIVE" ? "connected" : "reconnect";
					changed = true;
					const next = state;
					await this.#scope((sql) =>
						sql.query("UPDATE integration_accounts SET status = $2 WHERE connected_account_id = $1", [row.id, next]),
					);
					if (state === "connected")
						await this.#log(
							"app",
							`Connected another ${await this.#appName(appId)} account: ${row.label ?? "unnamed"}`,
						);
				}
			}
			accounts.push({ id: row.id, label: row.label ?? "Another account", main: false, status: state });
		}
		return { accounts, changed };
	}

	/**
	 * Adds another account of a connected app (a personal Gmail beside the work one): the provider's sign-in page, or
	 * the account's API key. The main account stays what bots use unless they name this one.
	 */
	async addAppAccount(appId: string, label: string, apiKey?: string): Promise<{ authorizeUrl?: string }> {
		const provider = this.#config.integration;
		const name = label.trim().slice(0, 40);
		if (!name) throw new Error("Name the account, such as Work or Personal.");
		if (!provider || sourceOf(await this.#sources(), appId) !== "composio")
			throw new Error("Only apps connected through Connect apps' sign-in can have more than one account.");
		const entry = await this.#entry(appId);
		if (!entry || entry.connection?.status !== "connected")
			throw new Error(`Connect ${entry?.name ?? appId} first; then add another account.`);
		const accounts = await this.appAccounts(appId);
		if (accounts.some((account) => account.label.toLowerCase() === name.toLowerCase()))
			throw new Error(`${entry.name} already has an account named ${name}.`);
		if (accounts.length >= APP_ACCOUNTS_MAX) throw new Error(`An app can have up to ${APP_ACCOUNTS_MAX} accounts.`);
		if (entry.auth === "api_key" && !apiKey) throw new Error(`${entry.name} needs an API key for each account.`);
		const started: { connectionId: string; redirectUrl?: string } =
			entry.auth === "api_key"
				? await provider.connectWithKey(appId, this.#accountId, apiKey!)
				: await provider.connect(
						appId,
						this.#accountId,
						`${this.#config.appOrigin}/connectors/${encodeURIComponent(appId)}`,
					);
		await this.#scope((sql) =>
			sql.query(
				"INSERT INTO integration_accounts (connected_account_id, account_id, app_id, extra, label, status) VALUES ($1, $2, $3, true, $4, $5)",
				[started.connectionId, this.#accountId, appId, name, started.redirectUrl ? "pending" : "connected"],
			),
		);
		if (!started.redirectUrl) await this.#log("app", `Connected another ${entry.name} account: ${name}`);
		return started.redirectUrl ? { authorizeUrl: started.redirectUrl } : {};
	}

	/** Renames one of the app's accounts (the main one too). */
	async labelAppAccount(appId: string, id: string, label: string): Promise<void> {
		const name = label.trim().slice(0, 40);
		if (!name) throw new Error("Name the account, such as Work or Personal.");
		const accounts = await this.appAccounts(appId);
		if (!accounts.some((account) => account.id === id)) throw new Error("No such account.");
		if (accounts.some((account) => account.id !== id && account.label.toLowerCase() === name.toLowerCase()))
			throw new Error(`Another account is already named ${name}.`);
		await this.#scope((sql) =>
			sql.query("UPDATE integration_accounts SET label = $3 WHERE connected_account_id = $1 AND app_id = $2", [
				id,
				appId,
				name,
			]),
		);
	}

	/** Removes an extra account: revoked at the provider first. The main account goes with Disconnect. */
	async removeAppAccount(appId: string, id: string): Promise<void> {
		const account = (await this.appAccounts(appId)).find((one) => one.id === id);
		if (!account) throw new Error("No such account.");
		if (account.main) throw new Error("The main account goes when you disconnect the app.");
		const provider = this.#config.integration;
		if (provider && !(await provider.deleteConnection(id).catch(() => false)))
			throw new Error("The account could not be signed out at the provider. Try again in a minute.");
		await this.#scope((sql) => sql.query("DELETE FROM integration_accounts WHERE connected_account_id = $1", [id]));
		await this.#log("app", `Removed the ${await this.#appName(appId)} account ${account.label}`);
	}

	/**
	 * The connection a tool call runs with: the main account, or the one `account` names (by its label, any case).
	 * Throws, naming the accounts there are, when no connected account has that name.
	 */
	async connectionFor(
		appId: string,
		account?: string,
	): Promise<{ id: string; label: string; main: boolean } | undefined> {
		const wanted = account?.trim().toLowerCase();
		if (!wanted) {
			const id = await this.latestConnection(appId);
			if (!id) return undefined;
			const label = (await this.appAccounts(appId))[0]?.label ?? MAIN_LABEL;
			return { id, label, main: true };
		}
		const accounts = await this.appAccounts(appId);
		const found = accounts.find((one) => one.label.toLowerCase() === wanted);
		if (!found)
			throw new Error(
				`No ${appId} account is named "${account}". Its accounts: ${accounts.map((one) => one.label).join(", ") || "none"}.`,
			);
		if (found.status === "pending") throw new Error(`The ${found.label} account has not finished signing in yet.`);
		if (found.status === "reconnect")
			throw new Error(`The ${found.label} account needs to be reconnected in Connect apps.`);
		return { id: found.id, label: found.label, main: found.main };
	}

	// ─── An app's skills and a plugin's parts (spec section 18) ─────────────────

	/** Roles a bot can give a helper: each a name, when to use it, and the instructions the helper follows. */
	helperPresets(): Promise<HelperPreset[]> {
		return this.#scope((sql) => readDoc(sql, this.#accountId, HELPER_PRESETS, () => [] as HelperPreset[]));
	}

	/** The skills written for an app, added once each when the owner asks for them. */
	async #addAppSkills(entry: CatalogEntry, wanted: boolean): Promise<void> {
		if (!wanted || entry.skills.length === 0) return;
		await this.#scope(async (sql) => {
			const library = new SkillLibrary(sql, this.#accountId);
			const existing = (await library.list({ scope: "app" })).filter((skill) => skill.appId === entry.id);
			for (const skill of entry.skills)
				if (!existing.some((have) => have.name === skill.name))
					await library.add({
						name: skill.name,
						description: skill.description,
						content: skill.description,
						scope: "app",
						appId: entry.id,
					});
		});
	}

	/**
	 * A connected plugin's own files, read from its marketplace: command files and skills become skills the owner runs
	 * with "/", agent files become helper presets. False when the plugin has none. The files are read before the
	 * transaction that stores them, so no request holds a pooled connection.
	 */
	async #addPluginParts(appId: string): Promise<boolean> {
		const plugin = await this.#scope((sql) => pluginParts(sql, appId));
		if (!plugin || plugin.parts.length === 0) return false;
		const fetcher = this.#config.transport ? (url: string) => this.#config.transport!(new URL(url), {}) : undefined;
		const read: { kind: string; name: string; description: string; content: string; uploads?: SkillFileUpload[] }[] =
			[];
		// Each file read is a request: one connect brings at most this many skill files.
		let budget = PLUGIN_SKILL_FILES_MAX;
		for (const part of plugin.parts) {
			const file = await fetchPluginPart(plugin.repo, part, fetcher).catch(() => undefined);
			if (!file?.content) continue;
			const brought =
				part.kind !== "agent" && part.files?.length
					? await fetchPluginSkillFiles(plugin.repo, part, budget, fetcher).catch(() => undefined)
					: undefined;
			budget -= brought?.uploads.length ?? 0;
			read.push({
				kind: part.kind,
				name: file.name,
				description: file.description,
				content: file.content.slice(0, PLUGIN_TEXT_MAX),
				...(brought ? { uploads: brought.uploads } : {}),
			});
		}
		await this.#scope(async (sql) => {
			const library = new SkillLibrary(sql, this.#accountId);
			const mine = (await library.list({ scope: "app" })).filter((skill) => skill.appId === appId);
			const presets = (await readDoc(sql, this.#accountId, HELPER_PRESETS, () => [] as HelperPreset[])).filter(
				(preset) => preset.appId !== appId,
			);
			for (const file of read) {
				if (file.kind === "agent") {
					presets.push({ name: file.name, description: file.description, instructions: file.content, appId });
					continue;
				}
				const description = file.description || (file.kind === "command" ? `The /${file.name} command` : "");
				const old = mine.find((skill) => skill.name === file.name);
				const skill = old
					? await library.update(old.id, { description, content: file.content })
					: await library.add({ name: file.name, description, content: file.content, scope: "app", appId });
				// Files that do not fit a skill's limits are left behind; the skill's steps still arrive.
				if (file.uploads || old?.files?.length)
					await library
						.replaceFiles(skill.id, file.uploads ?? [])
						.catch((error: unknown) =>
							console.warn("plugin skill files", appId, file.name, error instanceof Error ? error.message : error),
						);
			}
			await updateDoc(
				sql,
				this.#accountId,
				HELPER_PRESETS,
				() => [] as HelperPreset[],
				() => presets.slice(0, HELPER_PRESETS_MAX),
			);
		});
		return true;
	}

	// ─── App events (spec section 12) ─────────────────────────────────────────

	/**
	 * The events a provider app can start a routine on, kept for a day per app; none for other sources, which have no
	 * event channel. Only events that need no settings of their own are offered: they are registered as they are.
	 */
	async appEvents(appId: string): Promise<{ id: string; name: string; description: string }[]> {
		const provider = this.#config.integration;
		if (!provider || sourceOf(await this.#sources(), appId) !== "composio") return [];
		const key = `app-events:${appId}`;
		type Cached = { at: number; events: { id: string; name: string; description: string }[] } | undefined;
		const cached = await this.#scope((sql) => readDoc<Cached>(sql, this.#accountId, key, () => undefined));
		if (cached && Date.now() - cached.at < APP_EVENTS_TTL_MS) return cached.events;
		try {
			const events = (await provider.triggerTypes(appId))
				.filter((type) => !type.requiresConfig)
				.map((type) => ({
					id: type.slug,
					name: type.name,
					description: type.description.replace(/\s+/g, " ").trim().slice(0, 300),
				}));
			await this.#scope((sql) => writeDoc(sql, this.#accountId, key, { at: Date.now(), events }));
			return events;
		} catch (error) {
			console.error("app events", error);
			return cached?.events ?? [];
		}
	}

	/** "Gmail: New Gmail Message" for run history and notices, from what is already stored (no call to the provider). */
	async appEventTitle(appId: string, slug?: string): Promise<string> {
		const catalog = await this.#config.database.system("integration catalog: read", (sql) =>
			readGlobal<{ entries: CatalogEntry[] }>(sql, CATALOG_CACHE),
		);
		const app = catalog?.entries.find((entry) => entry.id === appId)?.name ?? (await this.#appName(appId));
		if (!slug) return app;
		const events = await this.#scope((sql) =>
			readDoc<{ events: { id: string; name: string }[] } | undefined>(
				sql,
				this.#accountId,
				`app-events:${appId}`,
				() => undefined,
			),
		);
		return `${app}: ${events?.events.find((event) => event.id === slug)?.name ?? slug}`;
	}

	/**
	 * Makes the provider's trigger instances for this account match the app-event routing rows. When anything failed,
	 * `retryAppTriggers` (the worker's job) tries again. One reconcile at a time per account in this process: a change
	 * during a reconcile is picked up by one more pass.
	 */
	syncAppTriggers(): Promise<boolean> {
		const running = syncing.get(this.#accountId);
		if (running) {
			running.again = true;
			return running.done;
		}
		const entry: { again: boolean; done: Promise<boolean> } = { again: false, done: Promise.resolve(true) };
		entry.done = (async () => {
			try {
				let ok: boolean;
				do {
					entry.again = false;
					ok = await this.#reconcileAppTriggers().catch(
						(error: unknown) => (console.error("app triggers", error), false),
					);
				} while (entry.again);
				if (!ok) await this.#config.retryAppTriggers?.(this.#accountId);
				return ok;
			} finally {
				syncing.delete(this.#accountId);
			}
		})();
		syncing.set(this.#accountId, entry);
		return entry.done;
	}

	async #reconcileAppTriggers(): Promise<boolean> {
		const provider = this.#config.integration;
		// A deleted account registers nothing: its deletion removes what it had, and routing rows may outlive that briefly.
		if (
			!provider ||
			(await this.#config.database.system("app triggers: deleted?", (sql) => isDeleted(sql, this.#accountId)))
		)
			return true;
		// Wanted: every event some routine of the account listens for, as "<app>:<SLUG>".
		const prefix = `${this.#accountId}:`;
		const { wanted, held } = await this.#scope(async (sql) => {
			const { rows } = await sql.query<{ route_key: string }>(
				"SELECT DISTINCT route_key FROM routine_triggers WHERE kind = 'composio'",
			);
			return {
				wanted: new Set(
					rows.flatMap((row) =>
						row.route_key.startsWith(prefix) && row.route_key.slice(prefix.length).includes(":")
							? [row.route_key.slice(prefix.length)]
							: [],
					),
				),
				// Each connected app's latest connection is the only one that may hold its events.
				held: await latestIntegrationAccounts(sql),
			};
		});
		// Nothing wanted and nothing connected through the provider: no instance can exist, so it is not asked.
		if (wanted.size === 0 && held.length === 0) return true;
		const connections = await this.connections();
		const accounts = held.filter((row) => connections[row.app_id]?.status === "connected");
		const appOf = new Map(accounts.map((row) => [row.connected_account_id, row.app_id.toLowerCase()]));
		let ok = true;
		const have = new Set<string>();
		for (const instance of await provider.triggerInstances(this.#accountId)) {
			const app = appOf.get(instance.connectedAccountId);
			const key = `${app}:${instance.slug.toUpperCase()}`;
			if (app && wanted.has(key) && !have.has(key)) {
				// One the provider turned off is registered again below, since it is still wanted.
				if (!instance.disabled) have.add(key);
			} else if (!(await provider.deleteTrigger(instance.id).catch(() => false))) ok = false;
		}
		for (const row of accounts)
			for (const key of wanted) {
				const app = row.app_id.toLowerCase();
				if (!key.startsWith(`${app}:`) || have.has(key)) continue;
				await provider
					.upsertTrigger(key.slice(app.length + 1), {
						connectedAccountId: row.connected_account_id,
						userId: this.#accountId,
					})
					.catch((error: unknown) => {
						console.error("app trigger", key, error);
						ok = false;
					});
			}
		return ok;
	}

	/**
	 * The provider says an app's sign-in expired: its current connection waits for the owner to connect again, since
	 * routines on its events stop firing. True when it did (the owner is then told); an older sign-in changes nothing.
	 */
	async appSignInExpired(appId: string, connectedAccountId: string): Promise<boolean> {
		// An extra account's sign-in ended: only that account shows Reconnect.
		const extra = await this.#scope(
			async (sql) =>
				(
					await sql.query(
						"UPDATE integration_accounts SET status = 'reconnect' WHERE connected_account_id = $1 AND extra AND status <> 'reconnect'",
						[connectedAccountId],
					)
				).rowCount ?? 0,
		);
		if (extra > 0) return true;
		if (
			(await this.latestConnection(appId)) !== connectedAccountId ||
			(await this.connections())[appId]?.status !== "connected"
		)
			return false;
		await this.#setConnection(appId, "reconnect");
		return true;
	}
}

/** A role a bot can give a helper: when to use it and the instructions the helper follows; from a plugin's agent file. */
export interface HelperPreset {
	name: string;
	description: string;
	instructions: string;
	/** The plugin it came with. */
	appId: string;
}

const HELPER_PRESETS = "helper-presets";
const HELPER_PRESETS_MAX = 100;
const PLUGIN_TEXT_MAX = 40_000;
const PLUGIN_SKILL_FILES_MAX = 200;

/** The app-event reconcile running for each account in this process. */
const syncing = new Map<string, { again: boolean; done: Promise<boolean> }>();
/** An app's event list is asked of the provider once a day. */
const APP_EVENTS_TTL_MS = 24 * 60 * 60_000;

/** Each app's newest provider connection. Runs in the account's scope. */
async function latestIntegrationAccounts(sql: Sql): Promise<{ connected_account_id: string; app_id: string }[]> {
	const { rows } = await sql.query<{ connected_account_id: string; app_id: string }>(
		"SELECT DISTINCT ON (app_id) connected_account_id, app_id FROM integration_accounts WHERE NOT extra ORDER BY app_id, seq DESC",
	);
	return rows;
}

/** One provider catalog refresh at a time per process; a failure leaves the stored copy as it was. */
const refreshing = new WeakMap<IntegrationProvider, Promise<CatalogEntry[]>>();

function refreshCatalog(database: Database, provider: IntegrationProvider): Promise<CatalogEntry[]> {
	const running = refreshing.get(provider);
	if (running) return running;
	const fetch = provider
		.catalog()
		.then(async (entries) => {
			await database
				.system("integration catalog: store", (sql) => writeGlobal(sql, CATALOG_CACHE, { at: Date.now(), entries }))
				.catch((error: unknown) => console.error("integration catalog store", error));
			return entries;
		})
		.catch((error: unknown) => {
			console.error("integration catalog", error);
			return [] as CatalogEntry[];
		})
		.finally(() => refreshing.delete(provider));
	refreshing.set(provider, fetch);
	return fetch;
}

/** A document shared by every account (the provider's catalog), in `global_docs`; read and written in the system scope. */
async function readGlobal<T>(sql: Sql, key: string): Promise<T | undefined> {
	const { rows } = await sql.query<{ value: T }>("SELECT value FROM global_docs WHERE key = $1", [key]);
	return rows[0]?.value;
}

async function writeGlobal<T>(sql: Sql, key: string, value: T): Promise<void> {
	await sql.query(
		"INSERT INTO global_docs (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
		[key, JSON.stringify(value)],
	);
}

/** How long a revoke the provider did not answer waits before the next try (the Worker's REVOKE_RETRY_MS). */
export const REVOKE_RETRY_MS = 10 * 60_000;
