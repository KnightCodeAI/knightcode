// Finding a server in the public MCP registry (registry.modelcontextprotocol.io), for Add your own server: the latest
// version of each server that has a streamable HTTP address (the transport KnightCode connects with), so picking one
// fills in its address and name. Only the owner's search words are sent, and only when they search.

/** One server the registry lists. */
export interface RegistryServer {
	/** Its registry name, such as app.linear/linear. */
	name: string;
	title: string;
	description: string;
	url: string;
	website?: string;
}

export const REGISTRY_URL = "https://registry.modelcontextprotocol.io/v0/servers";
const RESULTS_MAX = 20;
/** The words a search may have: two to a hundred characters. */
export const REGISTRY_QUERY = { min: 2, max: 100 } as const;

/** The registry's search address for `query`. */
export const registrySearchUrl = (query: string) =>
	`${REGISTRY_URL}?${new URLSearchParams({ search: query.trim(), version: "latest", limit: "50" })}`;

/** The registry's answer as servers KnightCode can connect to, each once, at most twenty. */
export function registryServers(answer: unknown): RegistryServer[] {
	const servers = (answer as { servers?: unknown })?.servers;
	if (!Array.isArray(servers)) throw new Error("The MCP registry gave an answer that could not be read.");
	const out: RegistryServer[] = [];
	const seen = new Set<string>();
	for (const item of servers) {
		const server = (item as { server?: Record<string, unknown> })?.server;
		if (!server || typeof server.name !== "string") continue;
		const remote = (Array.isArray(server.remotes) ? server.remotes : []).find(
			(entry): entry is { type: string; url: string } =>
				(entry as { type?: unknown })?.type === "streamable-http" &&
				typeof (entry as { url?: unknown }).url === "string" &&
				(entry as { url: string }).url.startsWith("https://"),
		);
		// A server whose address takes values of the owner's own ({tenant}) cannot be added as it is.
		if (!remote || /[{}]/.test(remote.url) || seen.has(remote.url)) continue;
		seen.add(remote.url);
		const title = typeof server.title === "string" && server.title.trim() ? server.title.trim() : server.name;
		out.push({
			name: server.name,
			title: title.slice(0, 60),
			description: typeof server.description === "string" ? server.description.slice(0, 300) : "",
			url: remote.url,
			...(typeof server.websiteUrl === "string" && server.websiteUrl.startsWith("https://")
				? { website: server.websiteUrl }
				: {}),
		});
		if (out.length >= RESULTS_MAX) break;
	}
	return out;
}
