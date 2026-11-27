// A small remote MCP server for tests (Streamable HTTP, JSON responses), standing in for an app's official server.
// It needs a bearer token, as hosted servers do, and offers three issue tools (one deletes, unmarked: its name says so). At /apps it also offers tools with a
// panel (MCP Apps): one the model and the panel may call, one for the panel only, one for the model only. At /sse it
// speaks the older HTTP+SSE transport instead, with the same tools: the stream names /messages, and answers come on it.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export const MCP_TEST_TOKEN = "mcp-test-token";

const TOOLS = [
	{
		name: "list_issues",
		description: "List open issues in a repository.",
		inputSchema: { type: "object", properties: { repo: { type: "string" } }, required: ["repo"] },
		annotations: { readOnlyHint: true },
	},
	{
		name: "create_issue",
		description: "Open an issue.",
		inputSchema: {
			type: "object",
			properties: { repo: { type: "string" }, title: { type: "string" } },
			required: ["repo", "title"],
		},
		annotations: { readOnlyHint: false, destructiveHint: false },
	},
	{
		name: "delete_issue",
		description: "Delete an issue.",
		inputSchema: {
			type: "object",
			properties: { repo: { type: "string" }, number: { type: "number" } },
			required: ["repo", "number"],
		},
		annotations: { readOnlyHint: false },
	},
];

export const PANEL_URI = "ui://weather/panel.html";
/**
 * A panel that speaks MCP Apps to its host: it asks `ui/initialize`, says it is ready, shows the tool result it is
 * sent, and its button asks the host to call `refresh_weather`, showing the host's answer.
 */
export const PANEL_HTML = `<!doctype html><title>Weather</title>
<body style="font:14px system-ui;margin:12px">
<p id=t>Weather panel: waiting for the host</p>
<button id=b>Refresh Delhi</button>
<p id=r></p>
<script>
let next = 0;
const waiting = new Map();
const host = (method, params) => new Promise((done) => { const id = ++next; waiting.set(id, done); parent.postMessage({ jsonrpc: "2.0", id, method, params }, "*"); });
window.addEventListener("message", (event) => {
	const m = event.data;
	if (m && m.id !== undefined && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); return; }
	if (m && m.method === "ui/notifications/tool-result") document.getElementById("t").textContent = "Result: " + m.params.content[0].text;
});
host("ui/initialize", { appCapabilities: {} }).then((answer) => {
	document.getElementById("t").textContent = "Connected to " + answer.result.hostInfo.name;
	parent.postMessage({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} }, "*");
	parent.postMessage({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: document.body.scrollHeight + 24 } }, "*");
});
document.getElementById("b").onclick = () => host("tools/call", { name: "refresh_weather", arguments: { city: "Delhi" } }).then((answer) => {
	document.getElementById("r").textContent = answer.error ? "Refused: " + answer.error.message : answer.result.content[0].text;
});
</script>`;

const APP_TOOLS = [
	{
		name: "show_weather",
		description: "Show the weather for a city in a panel.",
		inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
		annotations: { readOnlyHint: true },
		_meta: { ui: { resourceUri: PANEL_URI } },
	},
	{
		name: "refresh_weather",
		description: "Refresh the panel.",
		inputSchema: { type: "object", properties: { city: { type: "string" } } },
		annotations: { readOnlyHint: true },
		_meta: { ui: { resourceUri: PANEL_URI, visibility: ["app"] } },
	},
	{
		name: "admin_reset",
		description: "Reset the station.",
		inputSchema: { type: "object", properties: {} },
		annotations: { readOnlyHint: false },
		_meta: { ui: { resourceUri: PANEL_URI, visibility: ["model"] } },
	},
];

const read = (request: IncomingMessage) =>
	new Promise<string>((resolve) => {
		let body = "";
		request.on("data", (chunk) => (body += chunk));
		request.on("end", () => resolve(body));
	});

function answer(message: { id?: number | string; method: string; params?: Record<string, unknown> }, apps: boolean) {
	if (apps && message.method === "tools/list") return { tools: [...TOOLS, ...APP_TOOLS] };
	if (apps && message.method === "resources/read" && message.params?.uri === PANEL_URI)
		return { contents: [{ uri: PANEL_URI, mimeType: "text/html;profile=mcp-app", text: PANEL_HTML }] };
	if (apps && message.method === "tools/call" && String(message.params?.name).endsWith("_weather")) {
		const city = String((message.params?.arguments as Record<string, unknown> | undefined)?.city ?? "Pune");
		return { content: [{ type: "text", text: `${city}: 31°C` }], structuredContent: { city, temperature: 31 } };
	}
	switch (message.method) {
		case "initialize":
			return {
				protocolVersion: (message.params?.protocolVersion as string) ?? "2025-06-18",
				capabilities: { tools: {} },
				serverInfo: { name: "test-issues", version: "1.0.0" },
			};
		case "tools/list":
			return { tools: TOOLS };
		case "tools/call": {
			const args = (message.params?.arguments ?? {}) as Record<string, string>;
			if (message.params?.name === "list_issues")
				return { content: [{ type: "text", text: JSON.stringify([{ number: 1, title: `First issue in ${args.repo}` }]) }] };
			if (message.params?.name === "delete_issue")
				return { content: [{ type: "text", text: `Deleted #${args.number} in ${args.repo}` }] };
			return { content: [{ type: "text", text: `Opened "${args.title}" in ${args.repo}` }] };
		}
		case "ping":
			return {};
		default:
			return undefined;
	}
}

/** `port` 0 picks a free one; a live check runs it on a fixed port. */
export async function startMcpServer(port = 0): Promise<{ url: string; close(): Promise<void> }> {
	const streams = new Map<string, ServerResponse>();
	// POST /__mode "ok" | "revoked" | "down": refuse every token (a sign-in that expired) or drop connections, for checks
	// of how the app shows a server that stopped working.
	let mode = "ok";
	const server: Server = createServer(async (request, response) => {
		if (request.method === "POST" && request.url === "/__mode") {
			mode = (await read(request)).trim();
			response.writeHead(204).end();
			return;
		}
		if (mode === "down") {
			request.socket.destroy();
			return;
		}
		if (mode === "revoked" || request.headers.authorization !== `Bearer ${MCP_TEST_TOKEN}`) {
			response.writeHead(401, { "www-authenticate": 'Bearer realm="test"' }).end();
			return;
		}
		const path = new URL(request.url ?? "/", "http://x");
		if (request.method === "GET" && path.pathname === "/sse") {
			const session = crypto.randomUUID();
			response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
			response.write(`event: endpoint
data: /messages?session=${session}

`);
			streams.set(session, response);
			response.on("close", () => streams.delete(session));
			return;
		}
		if (request.method === "POST" && path.pathname === "/messages") {
			const stream = streams.get(path.searchParams.get("session") ?? "");
			if (!stream) return void response.writeHead(404).end();
			const message = JSON.parse(await read(request)) as { id?: number | string; method: string; params?: Record<string, unknown> };
			response.writeHead(202).end("Accepted");
			if (message.id === undefined) return;
			const result = answer(message, false);
			const body =
				result === undefined
					? { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } }
					: { jsonrpc: "2.0", id: message.id, result };
			stream.write(`event: message
data: ${JSON.stringify(body)}

`);
			return;
		}
		if (request.method !== "POST") {
			response.writeHead(405).end();
			return;
		}
		const message = JSON.parse(await read(request)) as { id?: number | string; method: string; params?: Record<string, unknown> };
		if (message.id === undefined) {
			response.writeHead(202).end();
			return;
		}
		const result = answer(message, request.url?.startsWith("/apps") === true);
		const body =
			result === undefined
				? { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } }
				: { jsonrpc: "2.0", id: message.id, result };
		response.writeHead(200, { "content-type": "application/json", "mcp-session-id": "test-session" }).end(JSON.stringify(body));
	});
	await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
	const address = server.address() as { port: number };
	return {
		url: `http://127.0.0.1:${address.port}/mcp`,
		close: () => {
			for (const stream of streams.values()) stream.end();
			return new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}
