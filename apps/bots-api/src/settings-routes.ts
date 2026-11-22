// The account's model and network settings: backup models, home routing, Tailscale, and 1Password (whose agent sign-in
// is not built until its integration is settled, as on the Worker). Copied from the Worker's api/settings.ts and the
// user object and account state (backupModels, homeRouting, updateHomeRouting, tailscale, joinTailscale,
// leaveTailscale); their edges changed to account documents and the account's credential store. Local model servers,
// and home routing's desktop view of them, come with the desktop link.
import { backupModels, setBackupModels } from "@knightcode/bots-adapters";
import { readDoc, updateDoc, writeDoc } from "@knightcode/bots-core/account";
import { accountCredentials } from "@knightcode/bots-core/vault";
import type { Credential } from "@knightcode/ai";
import type { HomeRouting, Tailscale } from "@knightcode/bots-protocol";
import { type Handlers, HttpError } from "./routes.ts";

const HOME_ROUTING = "home-routing";
const TAILSCALE = "tailscale";
const homeRoutingDefault = (): HomeRouting => ({ enabled: false, route: "desktop", failClosed: true, allowedPrivateHosts: [] });
const tailscaleDefault = (): Tailscale => ({ joined: false, hasKey: false });

export const SETTINGS_HANDLERS: Handlers = {
	getBackupModels: async (deps, principal) => ({
		models: await deps.database.account(principal.accountId, (sql) => backupModels(sql, principal.accountId)),
	}),
	setBackupModels: async (deps, principal, { models }) => ({
		models: await setBackupModels(deps.database, { models: deps.models, kek: deps.kek }, principal.accountId, models),
	}),
	getHomeRouting: async (deps, principal) =>
		deps.database.account(principal.accountId, (sql) => readDoc(sql, principal.accountId, HOME_ROUTING, homeRoutingDefault)),
	updateHomeRouting: async (deps, principal, patch) =>
		deps.database.account(principal.accountId, (sql) =>
			updateDoc(sql, principal.accountId, HOME_ROUTING, homeRoutingDefault, (routing) => ({
				...routing,
				...Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)),
			})),
		),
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
