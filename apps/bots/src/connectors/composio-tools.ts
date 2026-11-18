// Composio-backed app tools: deferred definitions, live app access and permissions, and the bot's existing approval gate.
import { defineTool, type ToolRegistration } from "@knightcode/durable";
import type { ActionIntent } from "../bot/actions.ts";
import { gateMessage, type GateResult } from "../bot/action-tools.ts";
import type { Env } from "../env.ts";
import { ComposioClient } from "./composio.ts";
import { permissionFor } from "./permissions.ts";

export interface ComposioToolContext {
	env: Env;
	accountId: string;
	/** Read again on execution, so a previously offered tool cannot retain revoked app access. */
	appIds(): readonly string[];
}

interface ToolDeps extends ComposioToolContext {
	gate(intent: ActionIntent, options: { alwaysAsk: boolean }): Promise<GateResult>;
	takeResult(actionId: string): string | undefined;
}

/** An app's tool definitions are the same for every account: one fetch serves every bot opening for ten minutes. */
const definitionsCache = new Map<string, { at: number; definitions: ReturnType<ComposioClient["tools"]> }>();
function appDefinitions(client: ComposioClient, baseUrl: string | undefined, appId: string): ReturnType<ComposioClient["tools"]> {
	const key = `${baseUrl ?? ""} ${appId}`;
	const held = definitionsCache.get(key);
	if (held && Date.now() - held.at < 10 * 60_000) return held.definitions;
	const definitions = client.tools(appId);
	definitionsCache.set(key, { at: Date.now(), definitions });
	// A failed fetch is not kept: the next bot asks again.
	definitions.catch(() => definitionsCache.delete(key));
	return definitions;
}

/** Registers only selected, connected apps; tool schemas stay behind tool_search until needed. */
export async function composioTools(deps: ToolDeps): Promise<ToolRegistration[]> {
	if (!deps.env.COMPOSIO_API_KEY || deps.appIds().length === 0) return [];
	const client = new ComposioClient({ apiKey: deps.env.COMPOSIO_API_KEY, baseUrl: deps.env.COMPOSIO_BASE_URL });
	// Only this bot's apps cross over: the whole catalog is well over a thousand entries, sent to every bot opening.
	const catalog = await deps.env.USER.get(deps.env.USER.idFromName(deps.accountId)).catalog({ ids: deps.appIds() });
	const held = await deps.env.DB.prepare("SELECT app_id FROM composio_accounts WHERE account_id = ?").bind(deps.accountId).all<{ app_id: string }>();
	const connected = new Set(held.results.map((row) => row.app_id));
	const tools: ToolRegistration[] = [];
	for (const app of catalog) {
		if (!deps.appIds().includes(app.id) || !connected.has(app.id) || app.connection?.status !== "connected") continue;
		// An app outage must not prevent the bot from starting with its other tools.
		const definitions = await appDefinitions(client, deps.env.COMPOSIO_BASE_URL, app.id).catch((error: unknown) => {
			console.error("Composio tool discovery", app.id, error);
			return [];
		});
		for (const definition of definitions) {
			// Wire boundary: do not offer a different toolkit's definitions under this app's authorization.
			if (definition.toolkit.slug !== app.id) continue;
			tools.push(defineTool({
				name: definition.slug,
				description: `${app.name}: ${definition.description}${app.usageNote ? `\nOwner's usage note: ${app.usageNote}` : ""}`,
				deferred: true,
				parameters: definition.input_parameters,
				execute: async (args) => {
					try {
						const current = await resolveTool(app.id, definition.slug, deps);
						const result = await deps.gate({
							tool: `${app.id}.${definition.slug}`,
							title: `${app.name}: ${definition.name}`,
							target: app.id,
							args,
						}, { alwaysAsk: current.permission === "approval" });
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
			}) as ToolRegistration);
		}
	}
	return tools;
}

/** Rechecks authorization at delivery time and sends the exact tool version and the owner's connected account. */
export async function executeComposioTool(
	appId: string,
	tool: string,
	args: Record<string, unknown>,
	approval: "approved" | "automatic",
	context: ComposioToolContext,
): Promise<unknown> {
	const resolved = await resolveTool(appId, tool, context);
	if (resolved.permission === "approval" && approval !== "approved") throw new Error("This app tool needs the owner's approval.");
	return resolved.client.execute(tool, { connectionId: resolved.connectionId, userId: context.accountId, args, version: resolved.tool.version });
}

async function resolveTool(appId: string, slug: string, context: ComposioToolContext) {
	if (!context.appIds().includes(appId)) throw new Error(`This bot has no access to ${appId}. Enable it in the bot's settings.`);
	if (!context.env.COMPOSIO_API_KEY) throw new Error("Composio is not configured.");
	const app = (await context.env.USER.get(context.env.USER.idFromName(context.accountId)).catalog({ ids: [appId] }))[0];
	if (app?.connection?.status !== "connected") throw new Error(`${appId} needs to be connected first.`);
	// A reconnect supersedes earlier attempts; old rows remain until their credentials are revoked.
	const held = await context.env.DB.prepare("SELECT connected_account_id FROM composio_accounts WHERE account_id = ? AND app_id = ? ORDER BY rowid DESC LIMIT 1")
		.bind(context.accountId, appId).first<{ connected_account_id: string }>();
	if (!held) throw new Error(`${appId} has no Composio connection.`);
	const client = new ComposioClient({ apiKey: context.env.COMPOSIO_API_KEY, baseUrl: context.env.COMPOSIO_BASE_URL });
	const tool = await client.tool(slug);
	// Wire boundary: the tool must belong to the app whose connection will authorize it.
	if (tool.toolkit.slug !== appId) throw new Error(`${slug} is not a tool for ${appId}.`);
	const permission = permissionFor(app.permissions, { name: slug, annotations: { readOnlyHint: tool.tags.includes("readOnlyHint") } });
	if (permission === "blocked") throw new Error(`${slug} is blocked in this app's permissions.`);
	if (await client.connectionStatus(held.connected_account_id) !== "ACTIVE") throw new Error(`${appId} needs to be reconnected.`);
	// A settings edit may have removed access while provider metadata was loading.
	if (!context.appIds().includes(appId)) throw new Error(`This bot no longer has access to ${appId}.`);
	return { client, tool, connectionId: held.connected_account_id, permission };
}

function text(value: string, isError = false) {
	return { output: [{ type: "text" as const, text: value }], ...(isError ? { isError } : {}) };
}
