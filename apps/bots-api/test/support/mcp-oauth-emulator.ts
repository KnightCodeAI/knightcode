// Tests only. A remote MCP server that signs in with OAuth, on loopback: it answers 401 with its protected-resource
// metadata until it is sent the token its own sign-in issued, registers a client dynamically, and records what the
// registration and the token exchange were sent. Copied from the Worker's test/mcp-servers.test.ts (oauthServer), which
// stubbed the global fetch; here it is a real server, reached like any other through the connectors' transport.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

/** What the server saw: the client's registration, and the token exchange's form. */
export interface OAuthSeen {
	register?: Record<string, unknown>;
	token?: URLSearchParams;
}

/** Starts the server on a free loopback port; its MCP endpoint is `${origin}/mcp`. */
export async function startOAuthMcpServer(): Promise<{
	origin: string;
	seen: OAuthSeen;
	close(): Promise<void>;
}> {
	const seen: OAuthSeen = {};
	let origin = "";
	const json = (response: ServerResponse, status: number, body: unknown) =>
		response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
	const server: Server = createServer(async (request, response) => {
		const { pathname } = new URL(request.url ?? "/", origin);
		if (pathname.startsWith("/.well-known/oauth-protected-resource"))
			return json(response, 200, { resource: `${origin}/mcp`, authorization_servers: [origin] });
		if (pathname.startsWith("/.well-known/oauth-authorization-server"))
			return json(response, 200, {
				issuer: origin,
				authorization_endpoint: `${origin}/authorize`,
				token_endpoint: `${origin}/token`,
				registration_endpoint: `${origin}/register`,
				response_types_supported: ["code"],
				code_challenge_methods_supported: ["S256"],
			});
		if (pathname === "/register") {
			seen.register = JSON.parse(await read(request)) as Record<string, unknown>;
			return json(response, 201, { ...seen.register, client_id: "client-1" });
		}
		if (pathname === "/token") {
			seen.token = new URLSearchParams(await read(request));
			return json(response, 200, { access_token: "access-1", token_type: "Bearer", expires_in: 3600, refresh_token: "refresh-1" });
		}
		if (pathname === "/mcp") {
			if (request.headers.authorization !== "Bearer access-1")
				return response
					.writeHead(401, {
						"www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
					})
					.end();
			const message = JSON.parse(await read(request)) as { id?: number; method: string; params?: { protocolVersion?: string } };
			if (message.id === undefined) return response.writeHead(202).end();
			const result =
				message.method === "initialize"
					? { protocolVersion: message.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "oauth-test", version: "1" } }
					: message.method === "tools/list"
						? { tools: [{ name: "whoami", description: "Who is signed in.", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } }] }
						: { content: [{ type: "text", text: "signed in as owner" }] };
			return json(response, 200, { jsonrpc: "2.0", id: message.id, result });
		}
		response.writeHead(404).end();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	return { origin, seen, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

function read(request: IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		let body = "";
		request.on("data", (chunk) => (body += chunk));
		request.on("end", () => resolve(body));
		request.on("error", reject);
	});
}
