// Connector settings from the variables the composition roots read (bots-api and bots-worker share them): COMPOSIO_API_KEY
// and COMPOSIO_BASE_URL turn the integration provider on; EMULATE_MCP_URL names the one host a connector may reach on a
// private address (the development MCP emulator); SANDBOX_ORIGIN and PANEL_ANCESTORS place the MCP App panels. Every
// connector request goes through the public-only transport.
import { sandboxOrigin } from "@knightcode/bots-core/connectors";
import type { IntegrationProvider } from "@knightcode/bots-ports";
import { publicOnlyFetch } from "../network/public-fetch.ts";
import { ComposioClient } from "../providers/integration/composio/index.ts";

/** How the connectors reach the outside. */
export interface ConnectorSettings {
	/** Composio; without a key its apps are not offered. */
	integration?: IntegrationProvider;
	/** Hosts a connector may reach on a private address (host or host:port). */
	allowPrivate: readonly string[];
	/** Each connector request's transport, refusing private addresses at connect time. */
	transport: (url: URL, init: RequestInit) => Promise<Response>;
	/** The origin that serves MCP App panels: SANDBOX_ORIGIN, else `https://sandbox-<app host>`. */
	sandboxOrigin: string;
	/** Origins besides the app and the desktop app that may frame a panel. */
	panelAncestors: readonly string[];
}

/**
 * The panels' origin: SANDBOX_ORIGIN, else the app host with "sandbox-" before it. A site reached by IP address has no
 * such name, so it must set SANDBOX_ORIGIN; the error says so at start rather than on the first request.
 */
function panelOrigin(configured: string | undefined, appOrigin: string): string {
	const origin = configured || sandboxOrigin(appOrigin);
	try {
		return new URL(origin).origin;
	} catch {
		throw new Error(`SANDBOX_ORIGIN is needed: ${appOrigin} has no "sandbox-" sibling name for MCP App panels`);
	}
}

/** The connectors' settings from `env`, for the site at `appOrigin`. */
export function connectorSettingsFrom(
	env: Readonly<Record<string, string | undefined>>,
	appOrigin: string,
): ConnectorSettings {
	const key = env.COMPOSIO_API_KEY?.trim();
	const baseUrl = env.COMPOSIO_BASE_URL?.trim();
	const emulator = env.EMULATE_MCP_URL?.trim();
	const allowPrivate = emulator ? [new URL(emulator).host] : [];
	return {
		...(key
			? {
					integration: new ComposioClient({
						apiKey: key,
						...(baseUrl ? { baseUrl } : {}),
						// An emulator at COMPOSIO_BASE_URL names upload addresses on its own host.
						uploadFetch: publicOnlyFetch(baseUrl ? [...allowPrivate, new URL(baseUrl).host] : allowPrivate),
					}),
				}
			: {}),
		allowPrivate,
		transport: publicOnlyFetch(allowPrivate),
		sandboxOrigin: panelOrigin(env.SANDBOX_ORIGIN?.trim(), appOrigin),
		panelAncestors: (env.PANEL_ANCESTORS ?? "")
			.split(",")
			.map((origin) => origin.trim())
			.filter(Boolean),
	};
}
