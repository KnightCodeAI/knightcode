// The account's local model servers (spec section 5): the list in Settings, finding a server's models, and the
// account's models with them included, every request sent through the owner's desktop app with the server's key added
// here. While a server's models are being looked up (before it is saved), its address is on the desktop's allow-list
// for that lookup only. Copied from the Worker's user object (localModels, saveLocalServer, removeLocalServer,
// findLocalModels, localModelFetch, #localHosts, #probing); their edges changed to account documents (the lookups in
// progress are one too, since the desktop may read its allow-list from another process) and the relay.
import { readDoc, updateDoc, writeDoc } from "@knightcode/bots-core/account";
import { accountModels, localProviderId, type ModelsConfig, withLocalModels } from "@knightcode/bots-core/bots";
import { accountCredentials } from "@knightcode/bots-core/vault";
import type { Credential } from "@knightcode/ai";
import type { MutableModels } from "@knightcode/ai/models";
import type { HomeRouting, LocalModelServer, LocalModels } from "@knightcode/bots-protocol";
import type { Database } from "@knightcode/bots-ports";
import type pg from "pg";
import { BACKUP_MODELS } from "../bots/backup-models.ts";
import { desktopFetch, desktopOnline } from "./desktop.ts";
import { DesktopGone, type DesktopRelay } from "./relay.ts";

const LOCAL_MODELS = "local-models";
const LOCAL_PROBING = "local-probing";
const LOCAL_SERVERS_MAX = 5;
/** What a new server's models are taken to hold until the owner says otherwise. */
const LOCAL_CONTEXT_DEFAULT = 32_768;
/** A lookup's allowance lapses after this, should its process die before taking it back. */
const PROBE_MS = 2 * 60_000;

export interface LocalModelsConfig {
	pool: pg.Pool;
	database: Database;
	kek: CryptoKey;
	models: ModelsConfig;
	/** Absent where no desktop can be reached (the local models are then not offered). */
	relay?: DesktopRelay;
}

const hostPort = (url: URL) => `${url.hostname.toLowerCase()}:${url.port || "80"}`;

/** A local model server's address, tidied: plain http (the desktop app makes a raw connection), no query, no trailing slash. */
function localServerUrl(raw: string): string {
	let url: URL;
	try {
		url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw.trim()) ? raw.trim() : `http://${raw.trim()}`);
	} catch {
		throw new Error("That is not an address. Try http://localhost:11434/v1.");
	}
	if (url.protocol !== "http:")
		throw new Error(
			"Use an http:// address, such as http://localhost:11434/v1. Servers on your own computer do not use https.",
		);
	if (url.username || url.password)
		throw new Error("Leave the user name and password out of the address; put a key in the API key box.");
	return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

export async function localModelServers(database: Database, accountId: string): Promise<LocalModelServer[]> {
	return database.account(accountId, (sql) => readDoc<LocalModelServer[]>(sql, accountId, LOCAL_MODELS, () => []));
}

export async function localModels(config: LocalModelsConfig, accountId: string): Promise<LocalModels> {
	return {
		servers: await localModelServers(config.database, accountId),
		desktopOnline: await desktopOnline(config.pool, accountId),
	};
}

/** Adds a server, or changes the one with `id`. */
export async function saveLocalServer(
	config: LocalModelsConfig,
	accountId: string,
	input: {
		id?: string;
		name: string;
		url: string;
		key?: string;
		models: string[];
		vision?: string[];
		contextWindow?: number;
	},
): Promise<LocalModels> {
	const url = localServerUrl(input.url);
	const servers = await localModelServers(config.database, accountId);
	const before = input.id ? servers.find((server) => server.id === input.id) : undefined;
	if (input.id && !before) throw new Error("That server is no longer in your list.");
	if (!before && servers.length >= LOCAL_SERVERS_MAX)
		throw new Error(`You can add up to ${LOCAL_SERVERS_MAX} local model servers.`);
	const name = input.name.trim().slice(0, 60);
	if (!name) throw new Error("Give the server a name.");
	if (servers.some((server) => server.id !== before?.id && server.name.toLowerCase() === name.toLowerCase()))
		throw new Error("Another server already has that name.");
	const models = [...new Set(input.models.map((model) => model.trim()).filter(Boolean))];
	if (models.some((model) => model.length > 200 || /\s/.test(model)))
		throw new Error("A model name has no spaces and at most 200 characters.");
	// Only chosen models can read images; left out, the server keeps its marks.
	const vision = (input.vision ?? before?.vision ?? []).filter((model) => models.includes(model));
	const id = before?.id ?? crypto.randomUUID().slice(0, 8);
	if (input.key)
		await accountCredentials(config.database, config.kek, accountId).modify(
			`local:${id}`,
			async () => ({ type: "api_key", key: input.key }) as Credential,
		);
	const next: LocalModelServer = {
		id,
		name,
		url,
		models,
		...(vision.length ? { vision } : {}),
		contextWindow: Math.min(
			2_000_000,
			Math.max(2_048, Math.round(input.contextWindow ?? before?.contextWindow ?? LOCAL_CONTEXT_DEFAULT)),
		),
		hasKey: Boolean(input.key) || (before?.hasKey ?? false),
	};
	await config.database.account(accountId, (sql) =>
		writeDoc(
			sql,
			accountId,
			LOCAL_MODELS,
			before ? servers.map((server) => (server.id === id ? next : server)) : [...servers, next],
		),
	);
	return localModels(config, accountId);
}

export async function removeLocalServer(
	config: LocalModelsConfig,
	accountId: string,
	id: string,
): Promise<LocalModels> {
	const servers = await localModelServers(config.database, accountId);
	if (!servers.some((server) => server.id === id)) return localModels(config, accountId);
	await config.database.account(accountId, async (sql) => {
		await writeDoc(
			sql,
			accountId,
			LOCAL_MODELS,
			servers.filter((server) => server.id !== id),
		);
		// A backup model that was on this server goes with it.
		await updateDoc<{ provider: string }[]>(
			sql,
			accountId,
			BACKUP_MODELS,
			() => [],
			(models) => models.filter((model) => model.provider !== localProviderId(id)),
		);
	});
	await accountCredentials(config.database, config.kek, accountId).delete(`local:${id}`);
	return localModels(config, accountId);
}

const localKey = async (config: LocalModelsConfig, accountId: string, id: string) => {
	const stored = await accountCredentials(config.database, config.kek, accountId).read(`local:${id}`);
	return stored?.type === "api_key" ? stored.key : undefined;
};

/** The model names a server lists (GET <address>/models), asked through the desktop app. */
export async function findLocalModels(
	config: LocalModelsConfig,
	accountId: string,
	rawUrl: string,
	key?: string,
	id?: string,
): Promise<string[]> {
	if (!config.relay) throw new Error("Local models are not available on this server.");
	const url = localServerUrl(rawUrl);
	const secret = key || (id ? await localKey(config, accountId, id) : undefined);
	const host = hostPort(new URL(url));
	const probing = (change: (hosts: Record<string, number>) => Record<string, number>) =>
		config.database.account(accountId, (sql) =>
			updateDoc<Record<string, number>>(sql, accountId, LOCAL_PROBING, () => ({}), change),
		);
	await probing((hosts) => ({ ...hosts, [host]: Date.now() + PROBE_MS }));
	let response: Response;
	let text: string;
	try {
		response = await desktopFetch(config.relay, accountId, new URL(`${url}/models`), {
			method: "GET",
			headers: { accept: "application/json", ...(secret ? { authorization: `Bearer ${secret}` } : {}) },
		});
		text = await response.text();
	} finally {
		await probing(({ [host]: _gone, ...rest }) => rest);
	}
	if (response.status === 401 || response.status === 403)
		throw new Error("The server wants an API key, or did not accept this one.");
	if (!response.ok)
		throw new Error(`The server answered ${response.status}. Check the address: it usually ends in /v1.`);
	let listed: unknown;
	try {
		listed = (JSON.parse(text) as { data?: unknown }).data;
	} catch {
		listed = undefined;
	}
	if (!Array.isArray(listed))
		throw new Error("That address did not answer like a model server. It usually ends in /v1.");
	return listed
		.flatMap((entry) => (typeof (entry as { id?: unknown })?.id === "string" ? [(entry as { id: string }).id] : []))
		.slice(0, 500);
}

/**
 * Home routing as the desktop app reads it to decide which private addresses it may connect to: the owner's own list,
 * their local model servers, and any address whose models are being looked up now. Those are reached only as models.
 */
export async function homeRoutingForDesktop(
	config: LocalModelsConfig,
	accountId: string,
	routing: HomeRouting,
): Promise<HomeRouting> {
	return {
		...routing,
		allowedPrivateHosts: [...new Set([...routing.allowedPrivateHosts, ...(await localHosts(config, accountId))])],
	};
}

/** host:port of each server, and of each lookup in progress. */
export async function localHosts(config: LocalModelsConfig, accountId: string): Promise<string[]> {
	const servers = await localModelServers(config.database, accountId);
	const probing = await config.database.account(accountId, (sql) =>
		readDoc<Record<string, number>>(sql, accountId, LOCAL_PROBING, () => ({})),
	);
	const now = Date.now();
	return [
		...new Set([
			...servers.map((server) => hostPort(new URL(server.url))),
			...Object.entries(probing).flatMap(([host, until]) => (until > now ? [host] : [])),
		]),
	];
}

/** The account's models, its local servers' among them, each request to one sent through the desktop app. */
export async function accountModelsWithLocal(config: LocalModelsConfig, accountId: string): Promise<MutableModels> {
	const models = accountModels(config.models, accountCredentials(config.database, config.kek, accountId));
	const relay = config.relay;
	if (!relay) return models;
	const servers = await localModelServers(config.database, accountId);
	return withLocalModels(models, servers, (server) => localFetch(config, relay, accountId, server));
}

/**
 * One model request to `server` through the desktop app. A request that cannot be sent is answered as a failed request
 * saying why, so the run reports that reason instead of a bare connection error (and does not retry a computer that is
 * off).
 */
function localFetch(
	config: LocalModelsConfig,
	relay: DesktopRelay,
	accountId: string,
	server: LocalModelServer,
): typeof globalThis.fetch {
	return async (input, init) => {
		const request = new Request(input as RequestInfo, init);
		const refuse = (message: string) =>
			Response.json({ error: { message, type: "local_model_unreachable" } }, { status: 424 });
		const url = new URL(request.url);
		const base = new URL(server.url);
		if (url.protocol !== "http:" || url.host !== base.host || !url.pathname.startsWith(base.pathname))
			return refuse(`${server.name}: not this server's address.`);
		const key = server.hasKey ? await localKey(config, accountId, server.id) : undefined;
		const headers = Object.fromEntries([...request.headers].filter(([name]) => name.toLowerCase() !== "authorization"));
		try {
			return await desktopFetch(relay, accountId, url, {
				method: request.method,
				headers: { ...headers, ...(key ? { authorization: `Bearer ${key}` } : {}) },
				...(request.method === "GET" || request.method === "HEAD" ? {} : { body: await request.text() }),
				signal: request.signal,
			});
		} catch (error) {
			return refuse(`${server.name}: ${error instanceof Error ? error.message : String(error)}`);
		}
	};
}

const HOME_ROUTING = "home-routing";

/** The account's home routing, off until the owner turns it on. */
export async function homeRouting(database: Database, accountId: string): Promise<HomeRouting> {
	return database.account(accountId, (sql) =>
		readDoc<HomeRouting>(sql, accountId, HOME_ROUTING, () => ({
			enabled: false,
			route: "desktop",
			failClosed: true,
			allowedPrivateHosts: [],
		})),
	);
}

/**
 * A page loaded through the owner's own connection when home routing goes through the desktop app (spec section 7): an
 * HTTP/1.1 GET over a connection the desktop makes. Undefined means "go direct" (routing off, or the link is down and
 * the owner chose to fall back to the cloud); with fail-closed and no link, the traffic stops. Copied from the
 * Worker's user object (homeFetch).
 */
export async function homeFetch(
	config: LocalModelsConfig,
	accountId: string,
	url: string,
): Promise<{ ok: true; status: number; body: string } | { ok: false; error: string } | undefined> {
	const routing = await homeRouting(config.database, accountId);
	if (!routing.enabled || routing.route !== "desktop") return undefined;
	const target = new URL(url);
	// The desktop app connects to a local model server for model requests only, never as a page for a bot.
	if ((await localHosts(config, accountId)).includes(hostPort(target)))
		return { ok: false, error: "That address is your local model server. Bots reach it only as a model." };
	// ponytail: plain HTTP only here; HTTPS through the route needs the computer's CONNECT proxy (TLS in Chrome).
	if (target.protocol !== "http:") return { ok: false, error: "Only http:// pages load through the home route here." };
	const offline = () =>
		routing.failClosed
			? { ok: false as const, error: "Home routing is on and the desktop app is offline, so traffic is stopped." }
			: undefined;
	if (!config.relay || !(await desktopOnline(config.pool, accountId))) return offline();
	try {
		const response = await desktopFetch(config.relay, accountId, target, {
			method: "GET",
			headers: { "user-agent": "KnightCode Bots" },
			signal: AbortSignal.timeout(30_000),
		});
		return { ok: true, status: response.status, body: await response.text() };
	} catch (error) {
		// The desktop app went away during the request: as if it had been offline from the start.
		if (error instanceof DesktopGone) return offline();
		return {
			ok: false,
			error: `The home route could not reach ${target.host} (${error instanceof Error ? error.message : String(error)}).`,
		};
	}
}
