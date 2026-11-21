// App tools from the integration provider (Composio): deferred definitions for the bot's selected, connected apps,
// each call checked again at the moment it runs (the bot still has the app, the app is still connected, the tool is not
// blocked) and decided by the bot's approval gate. Copied from the Worker's connectors/composio-tools.ts; its edges
// changed from `env` (the key, the user object, D1) to the account's connectors and the provider port.
import { defineTool, type ToolRegistration } from "@knightcode/durable";
import type { IntegrationProvider, IntegrationTool } from "@knightcode/bots-ports";
import type { ActionIntent } from "../actions/actions.ts";
import { gateMessage, type GateResult } from "../actions/action-tools.ts";
import type { AccountConnectors } from "./account.ts";
import { permissionFor } from "./permissions.ts";

export interface AppToolContext {
	provider: IntegrationProvider | undefined;
	connectors: AccountConnectors;
	accountId: string;
	/** Read again on execution, so a previously offered tool cannot retain revoked app access. */
	appIds(): Promise<readonly string[]>;
}

interface ToolDeps extends AppToolContext {
	gate(intent: ActionIntent, options: { alwaysAsk: boolean }): Promise<GateResult>;
	takeResult(actionId: string): string | undefined;
}

/** An app's tool definitions are the same for every account: one fetch serves every bot opening for ten minutes. */
const definitionsCache = new WeakMap<
	IntegrationProvider,
	Map<string, { at: number; definitions: Promise<IntegrationTool[]> }>
>();

function appDefinitions(provider: IntegrationProvider, appId: string): Promise<IntegrationTool[]> {
	let cache = definitionsCache.get(provider);
	if (!cache) definitionsCache.set(provider, (cache = new Map()));
	const held = cache.get(appId);
	if (held && Date.now() - held.at < 10 * 60_000) return held.definitions;
	const definitions = provider.tools(appId);
	cache.set(appId, { at: Date.now(), definitions });
	// A failed fetch is not kept: the next bot asks again.
	definitions.catch(() => cache.delete(appId));
	return definitions;
}

/** Registers only selected, connected apps; tool schemas stay behind tool_search until needed. */
export async function appTools(deps: ToolDeps): Promise<ToolRegistration[]> {
	const provider = deps.provider;
	const selected = await deps.appIds();
	if (!provider || selected.length === 0) return [];
	// Only this bot's apps: the whole catalog is well over a thousand entries.
	const catalog = await deps.connectors.catalog({ ids: selected });
	const connected = new Set(
		await Promise.all(selected.map(async (id) => ((await deps.connectors.latestConnection(id)) ? id : undefined))),
	);
	const tools: ToolRegistration[] = [];
	for (const app of catalog) {
		if (!connected.has(app.id) || app.connection?.status !== "connected") continue;
		// A server KnightCode reaches itself offers its tools through mcpServerTools, never through the provider.
		if (await deps.connectors.servers().config(app.id)) continue;
		// An app outage must not prevent the bot from starting with its other tools.
		const definitions = await appDefinitions(provider, app.id).catch((error: unknown) => {
			console.error("app tool discovery", app.id, error);
			return [];
		});
		for (const definition of definitions) {
			// Wire boundary: do not offer a different toolkit's definitions under this app's authorization.
			if (definition.toolkit.slug !== app.id) continue;
			tools.push(
				defineTool({
					name: definition.slug,
					description: `${app.name}: ${definition.description}${app.usageNote ? `\nOwner's usage note: ${app.usageNote}` : ""}`,
					deferred: true,
					parameters: definition.input_parameters as never,
					execute: async (args) => {
						try {
							const current = await resolveTool(app.id, definition.slug, deps);
							const result = await deps.gate(
								{
									tool: `${app.id}.${definition.slug}`,
									title: `${app.name}: ${definition.name}`,
									target: app.id,
									args: args as Record<string, unknown>,
								},
								{ alwaysAsk: current.permission === "approval" },
							);
							if (result.decision !== "run") {
								const message = gateMessage(result);
								return text(message.text, message.isError);
							}
							const response = deps.takeResult(result.actionId);
							return response === undefined ? text(gateMessage(result).text, true) : text(response);
						} catch (error) {
							return text(error instanceof Error ? error.message : String(error), true);
						}
					},
				}) as ToolRegistration,
			);
		}
	}
	return tools;
}

/** Rechecks authorization at delivery time and sends the exact tool version and the owner's connected account. */
export async function executeAppTool(
	appId: string,
	tool: string,
	args: Record<string, unknown>,
	approval: "approved" | "automatic",
	context: AppToolContext,
): Promise<unknown> {
	const resolved = await resolveTool(appId, tool, context);
	if (resolved.permission === "approval" && approval !== "approved")
		throw new Error("This app tool needs the owner's approval.");
	return resolved.provider.execute(tool, {
		connectionId: resolved.connectionId,
		userId: context.accountId,
		args,
		version: resolved.tool.version,
	});
}

async function resolveTool(appId: string, slug: string, context: AppToolContext) {
	if (!(await context.appIds()).includes(appId))
		throw new Error(`This bot has no access to ${appId}. Enable it in the bot's settings.`);
	const provider = context.provider;
	if (!provider) throw new Error("Composio is not configured.");
	const app = (await context.connectors.catalog({ ids: [appId] }))[0];
	if (app?.connection?.status !== "connected") throw new Error(`${appId} needs to be connected first.`);
	// A reconnect supersedes earlier attempts; old rows remain until their credentials are revoked.
	const connectionId = await context.connectors.latestConnection(appId);
	if (!connectionId) throw new Error(`${appId} has no Composio connection.`);
	const tool = await provider.tool(slug);
	// Wire boundary: the tool must belong to the app whose connection will authorize it.
	if (tool.toolkit.slug !== appId) throw new Error(`${slug} is not a tool for ${appId}.`);
	const permission = permissionFor(app.permissions, {
		name: slug,
		annotations: { readOnlyHint: tool.tags.includes("readOnlyHint") },
	});
	if (permission === "blocked") throw new Error(`${slug} is blocked in this app's permissions.`);
	if ((await provider.connectionStatus(connectionId)) !== "ACTIVE")
		throw new Error(`${appId} needs to be reconnected.`);
	// A settings edit may have removed access while provider metadata was loading.
	if (!(await context.appIds()).includes(appId)) throw new Error(`This bot no longer has access to ${appId}.`);
	return { provider, tool, connectionId, permission };
}

function text(value: string, isError = false) {
	return { output: [{ type: "text" as const, text: value }], ...(isError ? { isError } : {}) };
}
