import type { ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { McpAbortError, McpClient, SseTransport } from "../src/index.ts";
import { closeServers, listen, readBody } from "./helpers.ts";

/**
 * A server on the older HTTP+SSE transport: GET /sse opens the stream and names /messages; each POST there answers on
 * the stream. `endpoint` overrides the address it names.
 */
async function legacyServer(options: { endpoint?: string; token?: string } = {}) {
	let stream: ServerResponse | undefined;
	const seen: { method: string; path: string; auth?: string }[] = [];
	const origin = await listen(async (request, response) => {
		const path = new URL(request.url ?? "/", "http://x").pathname;
		seen.push({
			method: request.method ?? "",
			path,
			...(request.headers.authorization ? { auth: request.headers.authorization } : {}),
		});
		if (options.token && request.headers.authorization !== `Bearer ${options.token}`) {
			response.writeHead(401).end();
			return;
		}
		if (request.method === "GET" && path === "/sse") {
			response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
			response.write(`event: endpoint\ndata: ${options.endpoint ?? "/messages?sessionId=s1"}\n\n`);
			stream = response;
			return;
		}
		if (request.method === "POST" && path === "/messages") {
			const message = JSON.parse(await readBody(request)) as { id?: number; method: string };
			response.writeHead(202).end("Accepted");
			if (message.id === undefined) return;
			const result =
				message.method === "initialize"
					? { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "legacy", version: "1" } }
					: message.method === "tools/list"
						? { tools: [{ name: "echo", description: "Echo", inputSchema: { type: "object" } }] }
						: { content: [{ type: "text", text: "echoed" }] };
			stream?.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n\n`);
			return;
		}
		response.writeHead(404).end();
	});
	return { origin, seen };
}

describe("SseTransport", () => {
	afterEach(closeServers);

	it("opens the stream, posts to the endpoint the server names, and reads answers from the stream", async () => {
		const server = await legacyServer({ token: "t0k" });
		const client = new McpClient({ name: "test", version: "1", requestTimeoutMs: 5_000 });
		const transport = new SseTransport({ url: `${server.origin}/sse`, headers: { authorization: "Bearer t0k" } });
		await client.connect(transport);
		expect(transport.messageEndpoint?.pathname).toBe("/messages");
		expect((await client.listTools()).map((tool) => tool.name)).toEqual(["echo"]);
		expect(await client.callTool("echo", {})).toMatchObject({ content: [{ type: "text", text: "echoed" }] });
		await client.close();
		expect(server.seen.every((request) => request.auth === "Bearer t0k")).toBe(true);
		expect(
			server.seen.filter((request) => request.method === "POST").every((request) => request.path === "/messages"),
		).toBe(true);
	});

	it("refuses a message endpoint on another origin, so the token never leaves the server", async () => {
		const server = await legacyServer({ endpoint: "https://elsewhere.example.com/messages" });
		const transport = new SseTransport({ url: `${server.origin}/sse`, headers: { authorization: "Bearer secret" } });
		await expect(transport.start()).rejects.toThrow(/another origin/);
		expect(server.seen.filter((request) => request.method === "POST")).toEqual([]);
	});

	it("does not post a message whose caller aborted while the token was being fetched", async () => {
		const server = await legacyServer();
		// Hands out the token for the stream at once, then holds the next one until released.
		let calls = 0;
		let release: (() => void) | undefined;
		const transport = new SseTransport({
			url: `${server.origin}/sse`,
			authProvider: {
				token: async () => {
					if (calls++ > 0) await new Promise<void>((resolve) => (release = resolve));
					return "t0k";
				},
			},
		});
		await transport.start();
		const aborts = new AbortController();
		const sent = transport.send(
			{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo" } },
			{ signal: aborts.signal },
		);
		await expect.poll(() => release).toBeDefined();
		aborts.abort();
		release!();
		await expect(sent).rejects.toThrow(McpAbortError);
		expect(server.seen.filter((request) => request.method === "POST")).toEqual([]);
		await transport.close();
	});

	it("says when the address is not an event stream", async () => {
		const server = await legacyServer();
		await expect(new SseTransport({ url: `${server.origin}/nothing` }).start()).rejects.toThrow(/404/);
	});
});
