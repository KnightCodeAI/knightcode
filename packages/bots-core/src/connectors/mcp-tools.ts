// Tools from the MCP servers KnightCode reaches itself (the shipped servers and the owner's own): deferred definitions
// behind tool_search, each call decided by the app's permissions and the bot's approval gate, like every other app tool.
// Copied from the Worker's connectors/mcp-tools.ts.
import { defineTool, type ToolRegistration } from "@knightcode/durable";
import type { ActionIntent } from "../actions/actions.ts";
import { DESTRUCTIVE_REASON } from "./permissions.ts";
import { gateMessage, type GateResult, gateResult } from "../actions/action-tools.ts";
import { cleanSchema, type ServerTool } from "./mcp-servers.ts";

export interface McpToolDeps {
	/** The connected servers among the bot's apps, with their tools. */
	servers(): Promise<{ appId: string; name: string; usageNote?: string; tools: ServerTool[] }[]>;
	/** Read again on execution, so a tool offered earlier cannot keep revoked access. */
	appIds(): Promise<readonly string[]>;
	/** The owner's permission for the tool now; undefined when the server is no longer connected. */
	permission(appId: string, tool: string): Promise<"auto" | "approval" | "blocked" | undefined>;
	gate(
		intent: ActionIntent,
		options: { alwaysAsk: boolean | "app"; reason?: string; read?: boolean },
	): Promise<GateResult>;
	takeResult(actionId: string): string | undefined;
}

/** Providers accept letters, digits, "_" and "-" in a tool name, up to 64 characters. */
export function toolName(appId: string, tool: string): string {
	return `${appId}_${tool}`.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
}

const text = (value: string, isError = false) => ({
	output: [{ type: "text" as const, text: value }],
	...(isError ? { isError } : {}),
});

export async function mcpServerTools(deps: McpToolDeps): Promise<ToolRegistration[]> {
	if ((await deps.appIds()).length === 0) return [];
	// A server that is down must not stop the bot from starting with its other tools.
	const servers = await deps.servers().catch((error: unknown) => {
		console.error("MCP server tools", error);
		return [];
	});
	const tools: ToolRegistration[] = [];
	const taken = new Set<string>();
	for (const server of servers) {
		for (const tool of server.tools) {
			// A tool its server keeps for its panel (MCP Apps visibility) is not the model's to call.
			if (tool.app && !tool.app.visibility.includes("model")) continue;
			const name = toolName(server.appId, tool.name);
			if (taken.has(name)) continue;
			taken.add(name);
			tools.push(
				defineTool({
					name,
					description: `${server.name}: ${tool.description || tool.name}${server.usageNote ? `\nOwner's usage note: ${server.usageNote}` : ""}`,
					deferred: true,
					// Tools saved before schemas were cleaned at discovery are cleaned here too.
					parameters: cleanSchema(tool.inputSchema) as never,
					execute: async (input) => {
						const args = input as Record<string, unknown>;
						try {
							if (!(await deps.appIds()).includes(server.appId))
								return text(
									`This bot has no access to ${server.name}. The owner enables it in the bot's settings.`,
									true,
								);
							const permission = await deps.permission(server.appId, tool.name);
							if (permission === undefined) return text(`${server.name} needs to be connected again.`, true);
							if (permission === "blocked")
								return text(`${tool.name} is blocked in ${server.name}'s permissions.`, true);
							const result = await deps.gate(
								{
									tool: `${server.appId}.${tool.name}`,
									title: `${server.name}: ${tool.name}`,
									target: server.appId,
									args,
								},
								{
									alwaysAsk: permission === "approval" ? "app" : false,
									...(tool.destructive ? { reason: DESTRUCTIVE_REASON } : {}),
									...(tool.read ? { read: true } : {}),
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
