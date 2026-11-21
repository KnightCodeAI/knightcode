// MCP App panels (spec section 9): an app's interactive UI resource is served from a separate sandbox origin, never
// from the app's own, under a strict content security policy: no network access of its own, no framing except by
// KnightCode Bots, and only inline or HTTPS scripts and styles. The panel talks to the app over postMessage, which the
// client checks against this origin. Copied from the Worker's connectors/mcp-apps.ts; the sandbox origin may be set
// (SANDBOX_ORIGIN) where the app's host has no sibling domain, as in local development.
import { base64url, fromBase64url, hmac, hmacVerify } from "../auth/util.ts";

/** A panel's HTML is stored once per distinct body, up to this size. */
export const PANEL_HTML_MAX = 512 * 1024;
/** A panel link works this long; the client asks for a fresh one each time it shows the panel. */
export const PANEL_LINK_TTL_MS = 60 * 60_000;
/** The tool's input and result travel with the card up to this size each, serialized. */
export const PANEL_DATA_MAX = 64 * 1024;

/** A tool's MCP App: `_meta.ui.resourceUri` (or the older `_meta["ui/resourceUri"]`), a `ui://` resource. */
export interface ToolApp {
	resourceUri: string;
	/** Who may call the tool: the model, the panel, or both (the default). */
	visibility: ("model" | "app")[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

export function mcpAppOf(tool: { _meta?: Record<string, unknown> }): ToolApp | undefined {
	const meta = tool._meta ?? {};
	const ui = isRecord(meta.ui) ? meta.ui : {};
	const uri = typeof ui.resourceUri === "string" ? ui.resourceUri : meta["ui/resourceUri"];
	if (typeof uri !== "string" || !uri.startsWith("ui://")) return undefined;
	const visibility = Array.isArray(ui.visibility)
		? ui.visibility.filter((who): who is "model" | "app" => who === "model" || who === "app")
		: [];
	return { resourceUri: uri, visibility: visibility.length > 0 ? visibility : ["model", "app"] };
}

/**
 * The sandbox origin for an app origin: `https://sandbox-<app host>`. One label at the same level, so the domain's
 * ordinary certificate covers it, and a different origin, so a panel never reaches the app's cookies or storage (the
 * session cookie is host-only).
 */
export const sandboxOrigin = (appOrigin: string) => `https://sandbox-${new URL(appOrigin).host}`;

/** True for requests addressed to `sandbox` (the sandbox origin), which serves panels and nothing else. */
export const isSandboxRequest = (url: URL, sandbox: string) => url.host === new URL(sandbox).host;

/** `ancestors`: the origins allowed to frame a panel (the web app and the desktop app). */
export function panelPolicy(ancestors: string | string[]): string {
	return [
		"default-src 'none'",
		"script-src 'unsafe-inline' https:",
		"style-src 'unsafe-inline' https:",
		"img-src https: data: blob:",
		"font-src https: data:",
		"media-src https: data: blob:",
		"connect-src 'none'",
		"form-action 'none'",
		"base-uri 'none'",
		`frame-ancestors ${[ancestors].flat().join(" ")}`,
	].join("; ");
}

/** The panel's HTML as the sandbox origin serves it. */
export function panelResponse(html: string, ancestors: string | string[]): Response {
	return new Response(html, {
		headers: {
			"content-type": "text/html; charset=utf-8",
			"content-security-policy": panelPolicy(ancestors),
			"x-content-type-options": "nosniff",
			"referrer-policy": "no-referrer",
			"cross-origin-resource-policy": "cross-origin",
			"cache-control": "no-store",
		},
	});
}

/** Where a panel's HTML is kept: one object per account and distinct body. */
export const panelKey = (accountId: string, resource: string) => `panels/${accountId}/${resource}.html`;

/** The stored name of a panel body: its SHA-256, hex. */
export async function panelResource(html: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(html));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

interface PanelClaim {
	a: string;
	r: string;
	x: number;
}

/** A signed, expiring path segment naming one stored panel of one account. */
export async function panelToken(
	secret: string,
	accountId: string,
	resource: string,
	ttlMs = PANEL_LINK_TTL_MS,
): Promise<string> {
	const payload = base64url(
		new TextEncoder().encode(JSON.stringify({ a: accountId, r: resource, x: Date.now() + ttlMs } satisfies PanelClaim)),
	);
	return `${payload}.${await hmac(secret, `panel:${payload}`)}`;
}

/** The account and panel a token names, if it is genuine and unexpired. */
export async function readPanelToken(
	secret: string,
	token: string,
): Promise<{ accountId: string; resource: string } | undefined> {
	const [payload, signature, extra] = token.split(".");
	if (!payload || !signature || extra !== undefined) return undefined;
	if (!(await hmacVerify(secret, `panel:${payload}`, signature))) return undefined;
	try {
		const claim = JSON.parse(new TextDecoder().decode(fromBase64url(payload))) as PanelClaim;
		if (!(claim.x > Date.now()) || !/^[0-9a-f]{64}$/.test(claim.r) || typeof claim.a !== "string") return undefined;
		return { accountId: claim.a, resource: claim.r };
	} catch {
		return undefined;
	}
}

/** A value sent with the card, as JSON text: when small, else left out (the panel then gets the text result). */
export function capped(value: unknown): string | undefined {
	const text = value === undefined ? undefined : JSON.stringify(value);
	return text !== undefined && text.length <= PANEL_DATA_MAX ? text : undefined;
}
