// The connectors' routes (spec section 9): the catalog, connecting and disconnecting apps, the account's own MCP
// servers, and a chat's MCP App panels (their link on the sandbox origin, and a panel's tool call through the bot's
// approval gate). Copied from the Worker's api/workspace.ts (listCatalog to removeCustomServer, listHelperPresets) and
// BotObject's panelUrl and appAction; their edges changed from the objects to the account's connectors.
import type { Approval, Bot } from "@knightcode/bots-protocol";
import { gate, getApproval } from "@knightcode/bots-core/approvals";
import { accountBotIds, botEntity, ownedBot, updateBot } from "@knightcode/bots-core/bots";
import { appendAccountEvent } from "@knightcode/bots-db";
import { PANEL_LINK_TTL_MS, panelToken, type AccountConnectors } from "@knightcode/bots-core/connectors";
import { hostEntry } from "@knightcode/bots-core/threads";
import { forgetAppNudges } from "@knightcode/bots-adapters";
import type { Principal } from "@knightcode/bots-core/auth";
import type { Handlers, RouteDependencies } from "./routes.ts";
import { HttpError } from "./routes.ts";

/** What the connector routes need besides the shared dependencies. */
export interface ConnectorRoutes {
	/** The account's connectors. */
	connectors(accountId: string): AccountConnectors;
	/** A bot's apps changed: the process holding it builds its app tools again. */
	toolsChanged(botId: string): Promise<void>;
	/** The sandbox origin that serves panels, and the secret their links are signed with. */
	sandboxOrigin: string;
}

/** A connector failure the person can act on (a refused token, an address that does not answer) keeps its message. */
const said = <T>(work: Promise<T>): Promise<T> =>
	work.catch((error: unknown) => {
		if (error instanceof HttpError) throw error;
		throw new HttpError(400, "connector", (error instanceof Error ? error.message : String(error)).slice(0, 300));
	});

const notFound = (what: string) => new HttpError(404, "not_found", `no ${what}`);

const connectorsOf = (deps: RouteDependencies, principal: Principal) => deps.connectorRoutes.connectors(principal.accountId);

/** An app's accounts changed: the bots using it build its tools again, so each tool's account choice is current. */
async function appToolsChanged(deps: RouteDependencies, principal: Principal, appId: string): Promise<void> {
	const users = await deps.database.account(principal.accountId, async (sql) => {
		const ids: string[] = [];
		for (const botId of await accountBotIds(sql)) if (((await botEntity(sql, principal.accountId, botId)).appIds ?? []).includes(appId)) ids.push(botId);
		return ids;
	});
	for (const botId of users) await deps.connectorRoutes.toolsChanged(botId);
}

export const CONNECTOR_HANDLERS: Handlers = {
	listCatalog: async (deps, principal, filter) => ({
		entries: await connectorsOf(deps, principal).catalog({
			...(filter.q !== undefined ? { q: filter.q } : {}),
			...(filter.category !== undefined ? { category: filter.category } : {}),
		}),
	}),
	getCatalogEntry: async (deps, principal, { appId }) => {
		const entry = (await connectorsOf(deps, principal).catalog({ ids: [appId] }))[0];
		if (!entry) throw notFound(`app ${appId}`);
		return entry;
	},
	listAppEvents: async (deps, principal, { appId }) => ({ events: await connectorsOf(deps, principal).appEvents(appId) }),
	connectApp: async (deps, principal, { appId, skills, apiKey }) => {
		const connected = await said(connectorsOf(deps, principal).connectApp(appId, { skills, ...(apiKey ? { apiKey } : {}) }));
		return { entry: connected.entry, ...(connected.authorizeUrl ? { authorizeUrl: connected.authorizeUrl } : {}) };
	},
	listAppAccounts: async (deps, principal, { appId }) => {
		const { accounts, changed } = await connectorsOf(deps, principal).refreshAppAccounts(appId);
		if (changed) await appToolsChanged(deps, principal, appId);
		return { accounts };
	},
	addAppAccount: async (deps, principal, { appId, label, apiKey }) => {
		const added = await said(connectorsOf(deps, principal).addAppAccount(appId, label, apiKey));
		if (!added.authorizeUrl) await appToolsChanged(deps, principal, appId);
		return added;
	},
	renameAppAccount: async (deps, principal, { appId, id, label }) => {
		await said(connectorsOf(deps, principal).labelAppAccount(appId, id, label));
		await appToolsChanged(deps, principal, appId);
		return { ok: true };
	},
	removeAppAccount: async (deps, principal, { appId, id }) => {
		await said(connectorsOf(deps, principal).removeAppAccount(appId, id));
		await appToolsChanged(deps, principal, appId);
		return { ok: true };
	},
	disconnectApp: async (deps, principal, { appId }) => {
		await connectorsOf(deps, principal).disconnectApp(appId);
		// What preparation read from it goes too.
		await forgetAppNudges(deps.nudges, principal.accountId, appId);
		return { ok: true };
	},
	updateConnection: async (deps, principal, { appId, usageNote, permissions, name }) =>
		said(
			connectorsOf(deps, principal).updateConnection(appId, {
				...(usageNote !== undefined ? { usageNote } : {}),
				...(permissions !== undefined ? { permissions } : {}),
				...(name !== undefined ? { name } : {}),
			}),
		),
	addCustomServer: async (deps, principal, { name, url, auth, kind }) => said(connectorsOf(deps, principal).addCustomServer(name, url, auth, kind)),
	searchServerRegistry: async (deps, principal, { q }) => ({ servers: await said(connectorsOf(deps, principal).searchRegistry(q)) }),
	testServer: async (deps, principal, { url, auth, kind }) => connectorsOf(deps, principal).testServer(url, auth ?? { kind: "none" }, kind),
	checkConnection: async (deps, principal, { appId }) => said(connectorsOf(deps, principal).checkConnection(appId)),
	removeCustomServer: async (deps, principal, { appId }) => {
		await said(connectorsOf(deps, principal).removeCustomServer(appId));
		// Its bots lose it too: a server added again later under the same name starts with no bot using it.
		const bots = await deps.database.account(principal.accountId, async (sql) => {
			const changed: Bot[] = [];
			for (const botId of await accountBotIds(sql)) {
				const appIds = (await botEntity(sql, principal.accountId, botId)).appIds ?? [];
				if (appIds.includes(appId))
					changed.push(await updateBot(sql, principal.accountId, botId, { appIds: appIds.filter((id) => id !== appId) }));
			}
			return changed;
		});
		for (const bot of bots) {
			await deps.connectorRoutes.toolsChanged(bot.id);
			await appendAccountEvent(deps.pool, principal.accountId, { kind: "bot", bot });
		}
		return { ok: true };
	},
	// Names and what each is for; a preset's instructions are for the helper, not the list.
	listHelperPresets: async (deps, principal) => ({
		presets: (await connectorsOf(deps, principal).helperPresets()).map(({ name, description, appId }) => ({ name, description, appId })),
	}),

	getPanelUrl: async (deps, principal, { botId, entryId }) => {
		const card = await panelCard(deps, principal, botId, entryId);
		const token = await panelToken(deps.sessionSecret, principal.accountId, card.resource);
		return { url: `${deps.connectorRoutes.sandboxOrigin}/panel/${token}`, expiresAt: Date.now() + PANEL_LINK_TTL_MS };
	},
	/**
	 * A panel's `tools/call` (MCP Apps), through the same approval path as the model's own actions: the owner always
	 * approves it, and the bot gets the result. A tool the server marked for the model only is refused.
	 */
	appAction: async (deps, principal, { botId, entryId, action }) => {
		const card = await panelCard(deps, principal, botId, entryId);
		const call = (typeof action === "object" && action !== null ? action : {}) as { name?: unknown; arguments?: unknown };
		const name = typeof call.name === "string" ? call.name : "";
		const args = typeof call.arguments === "object" && call.arguments !== null && !Array.isArray(call.arguments) ? (call.arguments as Record<string, unknown>) : {};
		if (!name || !(await connectorsOf(deps, principal).mcpPanelMayCall(card.appId, name)))
			throw new HttpError(400, "panel", `The panel may not call ${name || "that tool"}.`);
		const result = await gate(
			deps.gateContext(principal, botId),
			{ tool: `${card.appId}.${name}`, title: `${card.title.split(":")[0]}: ${name} (from its panel)`, target: card.appId, args },
			{ alwaysAsk: true },
		);
		await deps.cardsChanged(principal.accountId, botId);
		if (result.decision !== "ask") return {};
		const approval = await deps.database.account(principal.accountId, (sql) => getApproval(sql, result.approvalId));
		if (!approval) return {};
		const { actionId: _action, createdAt: _created, ...plain } = approval;
		return { approval: plain as Approval };
	},
};

/** The bot's app-panel card `entryId`, for the principal's own bot. */
async function panelCard(deps: RouteDependencies, principal: Principal, botId: string, entryId: string) {
	const entry = await deps.database.account(principal.accountId, async (sql) => {
		await ownedBot(sql, botId);
		return hostEntry(sql, botId, entryId);
	});
	if (entry?.kind !== "card" || entry.card.type !== "app-panel") throw notFound(`app panel ${entryId}`);
	return entry.card;
}
