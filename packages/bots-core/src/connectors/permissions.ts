// Per-connector permissions (spec sections 9 and 13): reads, writes and individual tools are each Auto review, Needs
// approval or Blocked, and feed the approval decision. A tool counts as a read only when its server marks it
// read-only; anything else is a write, so an unmarked tool never slips through as harmless. A write that deletes or
// destroys something (its server marks it destructive, or its name's first verb is delete, trash, remove and the like)
// needs approval even when the app's writes run on their own; only the tool's own setting changes that. Copied from
// the Worker's connectors/permissions.ts.
import { type ConnectorPermissions, destroysByName, type PermissionLevel } from "@knightcode/bots-protocol";

/** What a new connection starts with: reads run under review, writes ask. */
export const DEFAULT_PERMISSIONS: ConnectorPermissions = { reads: "auto", writes: "approval", tools: {} };

export interface ConnectorTool {
	name: string;
	annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}

export const isRead = (tool: ConnectorTool) => tool.annotations?.readOnlyHint === true;

/** A write that deletes or destroys something, by its server's mark or its name; `appId` is the name's app prefix. */
export const isDestructive = (tool: ConnectorTool, appId?: string) =>
	!isRead(tool) && (tool.annotations?.destructiveHint === true || destroysByName(tool.name, appId));

/** What an approval card says when a tool asks because it deletes or destroys something. */
export const DESTRUCTIVE_REASON = "It deletes or removes something";

/** The tool's own setting, else its kind's: a destructive write asks even when the app's writes run on their own. */
export function permissionFor(permissions: ConnectorPermissions, tool: ConnectorTool, appId?: string): PermissionLevel {
	const own = permissions.tools[tool.name];
	if (own) return own;
	if (isRead(tool)) return permissions.reads;
	return permissions.writes === "auto" && isDestructive(tool, appId) ? "approval" : permissions.writes;
}

/**
 * How a connector call goes before the bot's approval mode is applied: refused outright, sent to the user, or left to
 * the mode (Never ask, Auto review with the reviewer, or Ask).
 */
export function connectorGate(level: PermissionLevel): "refuse" | "ask" | "mode" {
	return level === "blocked" ? "refuse" : level === "approval" ? "ask" : "mode";
}
