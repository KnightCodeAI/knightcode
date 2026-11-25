// The account's model and network settings: backup models, home routing, Tailscale, and 1Password (whose agent sign-in
// is not built until its integration is settled, as on the Worker). Copied from the Worker's api/settings.ts and the
// user object and account state (backupModels, homeRouting, updateHomeRouting, tailscale, joinTailscale,
// leaveTailscale, localModels to removeLocalServer); their edges changed to account documents, the account's credential
// store, and the desktop relay for local model servers.
import {
	backupModels,
	computerModel,
	findLocalModels,
	homeRoutingForDesktop,
	localHosts,
	localModels,
	removeLocalServer,
	saveLocalServer,
	setBackupModels,
	setComputerModel,
} from "@knightcode/bots-adapters";
import { readDoc, updateDoc, writeDoc } from "@knightcode/bots-core/account";
import { accountCredentials } from "@knightcode/bots-core/vault";
import type { Credential } from "@knightcode/ai";
import type { HomeRouting, Tailscale } from "@knightcode/bots-protocol";
import { publish, topics } from "@knightcode/bots-db";
import { type Handlers, HttpError, localModelsConfig } from "./routes.ts";

const HOME_ROUTING = "home-routing";
const TAILSCALE = "tailscale";
const homeRoutingDefault = (): HomeRouting => ({ enabled: false, route: "desktop", failClosed: true, allowedPrivateHosts: [] });
const tailscaleDefault = (): Tailscale => ({ joined: false, hasKey: false });

export const SETTINGS_HANDLERS: Handlers = {
	getBackupModels: async (deps, principal) => ({
		models: await deps.database.account(principal.accountId, (sql) => backupModels(sql, principal.accountId)),
	}),
	setBackupModels: async (deps, principal, { models }) => ({
		models: await setBackupModels(deps.database, localModelsConfig(deps), principal.accountId, models),
	}),
	getComputerModel: async (deps, principal) => {
		const model = await deps.database.account(principal.accountId, (sql) => computerModel(sql, principal.accountId));
		return model ? { model } : {};
	},
	setComputerModel: async (deps, principal, { model }) => {
		try {
			const kept = await setComputerModel(deps.database, localModelsConfig(deps), principal.accountId, model);
			return kept ? { model: kept } : {};
		} catch (error) {
			throw new HttpError(400, "invalid", (error instanceof Error ? error.message : String(error)).slice(0, 300));
		}
	},
	// The desktop app reads this to decide which private addresses it may connect to.
	getHomeRouting: async (deps, principal) => {
		const routing = await deps.database.account(principal.accountId, (sql) =>
			readDoc(sql, principal.accountId, HOME_ROUTING, homeRoutingDefault),
		);
		return principal.client === "desktop" ? homeRoutingForDesktop(localModelsConfig(deps), principal.accountId, routing) : routing;
	},
	updateHomeRouting: async (deps, principal, patch) => {
		// A local model server's address is not the owner's to add here: it is reached only as a model, and would
		// otherwise stay allowed for pages after the server is removed.
		const reserved = new Set(await localHosts(localModelsConfig(deps), principal.accountId));
		const allowed = patch.allowedPrivateHosts?.filter((host) => !reserved.has(host.toLowerCase()));
		return deps.database.account(principal.accountId, (sql) =>
			updateDoc(sql, principal.accountId, HOME_ROUTING, homeRoutingDefault, (routing) => ({
				...routing,
				...Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)),
				...(allowed ? { allowedPrivateHosts: allowed } : {}),
			})),
		);
	},
	getLocalModels: async (deps, principal) => localModels(localModelsConfig(deps), principal.accountId),
	findLocalModels: async (deps, principal, { url, key, id }) => ({
		models: await told(findLocalModels(localModelsConfig(deps), principal.accountId, url, key, id)),
	}),
	saveLocalServer: async (deps, principal, input) =>
		modelsChanged(deps, principal.accountId, await told(saveLocalServer(localModelsConfig(deps), principal.accountId, input))),
	removeLocalServer: async (deps, principal, { id }) =>
		modelsChanged(deps, principal.accountId, await removeLocalServer(localModelsConfig(deps), principal.accountId, id)),
	getTailscale: async (deps, principal) =>
		deps.database.account(principal.accountId, (sql) => readDoc(sql, principal.accountId, TAILSCALE, tailscaleDefault)),
	joinTailscale: async (deps, principal, { authKey, exitNode }) => {
		await accountCredentials(deps.database, deps.kek, principal.accountId).modify(
			"tailscale",
			async () => ({ type: "api_key", key: authKey }) as Credential,
		);
		const state: Tailscale = { joined: true, hasKey: true, ...(exitNode ? { exitNode } : {}) };
		await deps.database.account(principal.accountId, (sql) => writeDoc(sql, principal.accountId, TAILSCALE, state));
		return state;
	},
	leaveTailscale: async (deps, principal) => {
		await accountCredentials(deps.database, deps.kek, principal.accountId).delete("tailscale");
		const state: Tailscale = { joined: false, hasKey: false };
		await deps.database.account(principal.accountId, (sql) => writeDoc(sql, principal.accountId, TAILSCALE, state));
		return state;
	},
	// 1Password's agent sign-in is not built until its integration is settled (a human task).
	getOnePassword: async () => ({ connected: false, available: false }),
	connectOnePassword: async () => {
		throw new HttpError(503, "unavailable", "1Password sign-in is not available yet");
	},
	disconnectOnePassword: async () => ({ ok: true }),
};

/** A refusal the owner can act on (a bad address, a server that does not answer) keeps its sentence. */
async function told<T>(work: Promise<T>): Promise<T> {
	try {
		return await work;
	} catch (error) {
		throw new HttpError(400, "invalid", (error instanceof Error ? error.message : String(error)).slice(0, 300));
	}
}

/** The account's running bots hear that its local models changed, and offer the new ones from their next request. */
async function modelsChanged<T>(deps: Parameters<NonNullable<Handlers["getLocalModels"]>>[0], accountId: string, value: T): Promise<T> {
	await publish(deps.pool, { topic: topics.accountModels(accountId) });
	return value;
}
