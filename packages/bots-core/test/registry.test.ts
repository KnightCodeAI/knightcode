// The public MCP registry for Add your own server: servers KnightCode can connect to (a streamable HTTP address over
// https, with nothing of the owner's own to fill in), each once.
import { expect, it } from "vitest";
import { registrySearchUrl, registryServers } from "../src/connectors/registry.ts";

const entry = (server: Record<string, unknown>) => ({ server, _meta: {} });

it("keeps the servers with an https streamable HTTP address, each once, with their titles", () => {
	const servers = registryServers({
		servers: [
			entry({
				name: "app.linear/linear",
				title: "Linear",
				description: "Find and manage issues.",
				websiteUrl: "https://linear.app",
				remotes: [
					{ type: "sse", url: "https://mcp.linear.app/sse" },
					{ type: "streamable-http", url: "https://mcp.linear.app/mcp" },
				],
			}),
			entry({ name: "dev.example/cli-only", description: "A local command." }),
			entry({ name: "io.example/sse-only", remotes: [{ type: "sse", url: "https://example.com/sse" }] }),
			entry({
				name: "io.example/tenant",
				remotes: [{ type: "streamable-http", url: "https://{tenant}.example.com/mcp" }],
			}),
			entry({ name: "io.example/plain-http", remotes: [{ type: "streamable-http", url: "http://example.com/mcp" }] }),
			entry({
				name: "app.linear/linear-copy",
				remotes: [{ type: "streamable-http", url: "https://mcp.linear.app/mcp" }],
			}),
			entry({ name: "io.example/untitled", remotes: [{ type: "streamable-http", url: "https://u.example.com/mcp" }] }),
		],
	});
	expect(servers).toEqual([
		{
			name: "app.linear/linear",
			title: "Linear",
			description: "Find and manage issues.",
			url: "https://mcp.linear.app/mcp",
			website: "https://linear.app",
		},
		{ name: "io.example/untitled", title: "io.example/untitled", description: "", url: "https://u.example.com/mcp" },
	]);
	expect(() => registryServers({ error: "down" })).toThrow(/could not be read/);
});

it("asks for the latest version of each server, with the owner's words only", () => {
	expect(registrySearchUrl("  linear issues ")).toBe(
		"https://registry.modelcontextprotocol.io/v0/servers?search=linear+issues&version=latest&limit=50",
	);
});
