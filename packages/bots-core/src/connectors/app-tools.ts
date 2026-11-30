// App tools from the integration provider (Composio): deferred definitions for the bot's selected, connected apps,
// each call checked again at the moment it runs (the bot still has the app, the app is still connected, the tool is not
// blocked) and decided by the bot's approval gate. Copied from the Worker's connectors/composio-tools.ts; its edges
// changed from `env` (the key, the user object, D1) to the account's connectors and the provider port.
import { defineTool, type ToolRegistration } from "@knightcode/durable";
import type { IntegrationProvider, IntegrationTool } from "@knightcode/bots-ports";
import type { ActionIntent } from "../actions/actions.ts";
import { gateMessage, type GateResult, gateResult } from "../actions/action-tools.ts";
import type { AccountConnectors } from "./account.ts";
import {
	fileSlotSchemas,
	hasFileSlots,
	givesFiles,
	pinFiles,
	pinnedFiles,
	type ReadLibraryFile,
	uploadFiles,
} from "./app-files.ts";
import { DESTRUCTIVE_REASON, isDestructive, isRead, permissionFor } from "./permissions.ts";

export interface AppToolContext {
	provider: IntegrationProvider | undefined;
	connectors: AccountConnectors;
	accountId: string;
	/** Read again on execution, so a previously offered tool cannot retain revoked app access. */
	appIds(): Promise<readonly string[]>;
	/** A file in the bot's library, for a tool's file parameter; without it such tools take no file. */
	readFile?: ReadLibraryFile;
}

interface ToolDeps extends AppToolContext {
	gate(
		intent: ActionIntent,
		options: { alwaysAsk: boolean | "app"; reason?: string; read?: boolean },
	): Promise<GateResult>;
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
					// A file parameter takes a library file's id; the provider's upload reference is never offered.
					parameters: fileSlotSchemas(definition.input_parameters) as never,
					execute: async (args) => {
						try {
							const current = await resolveTool(app.id, definition.slug, deps);
							// The files are fixed before the gate, so the owner approves these bytes and the action sends them.
							const schema = current.tool.input_parameters;
							let input = args as Record<string, unknown>;
							if (hasFileSlots(schema)) {
								// Without uploads, only a call that actually sends a file is refused: an email without its
								// optional attachment still goes.
								if (!deps.readFile || !provider.upload) {
									if (await givesFiles(schema, input))
										return text(`${definition.slug} takes a file, which this bot cannot send to apps yet.`, true);
								} else input = await pinFiles(schema, input, deps.readFile);
							}
							const result = await deps.gate(
								{
									tool: `${app.id}.${definition.slug}`,
									// The card names the pinned files, so the owner sees what they let go out.
									title: withFiles(`${app.name}: ${definition.name}`, input),
									target: app.id,
									args: input,
								},
								{
									alwaysAsk: current.permission === "approval" ? "app" : false,
									...(current.destructive ? { reason: DESTRUCTIVE_REASON } : {}),
									...(current.read ? { read: true } : {}),
								},
							);
							if (result.decision !== "run") return gateResult(result);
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
	const schema = resolved.tool.input_parameters;
	let input = args;
	if (hasFileSlots(schema)) {
		const { provider } = resolved;
		// Without uploads, only a call that sets a file is refused; one without its optional attachment goes as it is.
		if (!context.readFile || !provider.upload) {
			if (await givesFiles(schema, args)) throw new Error(`${tool} takes a file, which cannot be sent to apps here.`);
		} else
			input = await uploadFiles(schema, args, context.readFile, (file) =>
				provider.upload!({ toolkit: appId, tool, name: file.name, mimeType: file.mime, bytes: file.bytes }),
			);
	}
	return resolved.provider.execute(tool, {
		connectionId: resolved.connectionId,
		userId: context.accountId,
		args: input,
		version: resolved.tool.version,
	});
}

/** Composio's states of a connection whose sign-in ended: the owner must connect the app again. */
const ENDED = new Set(["EXPIRED", "FAILED", "INACTIVE"]);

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
	const marked = {
		name: slug,
		annotations: {
			readOnlyHint: tool.tags.includes("readOnlyHint"),
			destructiveHint: tool.tags.includes("destructiveHint"),
		},
	};
	const permission = permissionFor(app.permissions, marked, appId);
	const destructive = isDestructive(marked, appId);
	if (permission === "blocked") throw new Error(`${slug} is blocked in this app's permissions.`);
	const status = await provider.connectionStatus(connectionId);
	if (status !== "ACTIVE") {
		// A sign-in that ended shows Reconnect in Connect apps and to every bot at once, not only to this call; the
		// catalog marks it connected again when it is active once more.
		if (ENDED.has(status)) await context.connectors.appSignInExpired(appId, connectionId).catch(() => false);
		throw new Error(`${appId} needs to be reconnected.`);
	}
	// A settings edit may have removed access while provider metadata was loading.
	if (!(await context.appIds()).includes(appId)) throw new Error(`This bot no longer has access to ${appId}.`);
	return { provider, tool, connectionId, permission, destructive, read: isRead(marked) };
}

function text(value: string, isError = false) {
	return { output: [{ type: "text" as const, text: value }], ...(isError ? { isError } : {}) };
}

/** A card title with the files an action sends: "Google Drive: Upload File (report.pdf, 2.1 KB)". */
function withFiles(title: string, input: Record<string, unknown>): string {
	const files = pinnedFiles(input);
	if (files.length === 0) return title;
	const size = (bytes: number) =>
		bytes < 1024
			? `${bytes} B`
			: bytes < 1024 * 1024
				? `${(bytes / 1024).toFixed(1)} KB`
				: `${(bytes / 1024 / 1024).toFixed(1)} MB`;
	return `${title} (${files.map((file) => `${file.name}, ${size(file.size)}`).join("; ")})`.slice(0, 300);
}
