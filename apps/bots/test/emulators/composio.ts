// An emulated Composio (v3 REST, the parts src/connectors/composio.ts uses), so tests never reach the real service.
import { createServer, type IncomingMessage } from "node:http";

export const COMPOSIO_TEST_KEY = "composio-test-key";

const TOOLKITS = [
	{ slug: "gmail", name: "Gmail", meta: { logo: "https://logos.example/gmail.png", description: "Email from Google.", categories: [{ name: "Productivity" }] } },
	{ slug: "workday", name: "Workday", meta: { logo: "https://logos.example/workday.png", description: "HR and payroll.", categories: [{ name: "Human Resources" }] } },
	{ slug: "xero", name: "Xero", meta: { logo: "https://logos.example/xero.png", description: "Accounting.", categories: [{ name: "Accounting" }] } },
];

const TOOLS = [
	{ slug: "WORKDAY_LIST_WORKERS", name: "List Workers", description: "List the connected Workday account's workers.", toolkit: { slug: "workday" }, input_parameters: { type: "object", properties: { limit: { type: "integer" } } }, tags: ["readOnlyHint"], version: "test-version" },
	{ slug: "GMAIL_GET_PROFILE", name: "Get Profile", description: "Read the connected Gmail user's profile.", toolkit: { slug: "gmail" }, input_parameters: { type: "object", properties: { user_id: { type: "string" } } }, tags: ["readOnlyHint"], version: "test-version" },
	{ slug: "GMAIL_SEND_EMAIL", name: "Send Email", description: "Send an email through Gmail.", toolkit: { slug: "gmail" }, input_parameters: { type: "object", properties: { to: { type: "string" } } }, tags: [], version: "test-version" },
];

const read = (request: IncomingMessage) =>
	new Promise<string>((resolve) => {
		let body = "";
		request.on("data", (chunk) => (body += chunk));
		request.on("end", () => resolve(body));
	});

export async function startComposio(): Promise<{ url: string; close(): Promise<void> }> {
	let connections = 0;
	const deleted = new Set<string>();
	const active = new Set<string>();
	const owners = new Map<string, string>();
	/** How many of the next deletes answer 503, for tests of an outage (POST /api/v3/__fail_deletes {count}). */
	let failDeletes = 0;
	/** Tools run, for tests (GET /api/v3/__executed). */
	const executed: { tool: string; connected_account_id: string; arguments: Record<string, unknown> }[] = [];
	const origin = () => `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	const server = createServer(async (request, response) => {
		const json = (status: number, body: unknown) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
		const url = new URL(request.url ?? "/", "http://composio");
		// Composio's hosted sign-in page: Allow goes back to the app's callback.
		const page = /^\/connect\/(ca_\d+)$/.exec(url.pathname);
		if (request.method === "GET" && page) {
			const next = url.searchParams.get("next") ?? "/";
			if (url.searchParams.get("allow") === "1") {
				active.add(page[1]!);
				return response.writeHead(302, { location: next }).end();
			}
			const allow = `${origin()}/connect/${page[1]}?allow=1&next=${encodeURIComponent(next)}`;
			const safe = allow.replace(/[&"<>]/g, (c) => `&#${c.charCodeAt(0)};`);
			return response.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><title>Connect</title><a href="${safe}">Allow</a>`);
		}
		if (request.headers["x-api-key"] !== COMPOSIO_TEST_KEY) return json(401, { error: "bad key" });
		if (request.method === "GET" && url.pathname === "/api/v3/__executed") return json(200, { executed });
		if (request.method === "GET" && url.pathname === "/api/v3/toolkits") {
			// Two pages, to exercise the cursor.
			const second = url.searchParams.get("cursor") === "page-2";
			return json(200, second ? { items: TOOLKITS.slice(2), next_cursor: null } : { items: TOOLKITS.slice(0, 2), next_cursor: "page-2" });
		}
		if (request.method === "GET" && url.pathname === "/api/v3/auth_configs") {
			const toolkit = url.searchParams.get("toolkit_slug");
			return json(200, { items: [{ id: `ac_${toolkit}`, status: "ENABLED", is_composio_managed: true, toolkit: { slug: toolkit } }] });
		}
		if (request.method === "POST" && url.pathname === "/api/v3/connected_accounts/link") {
			const body = JSON.parse(await read(request)) as { auth_config_id: string; user_id: string; callback_url: string };
			if (!body.auth_config_id.startsWith("ac_") || !body.user_id) return json(400, { error: "invalid auth config or user" });
			const id = `ca_${++connections}`;
			owners.set(id, body.user_id);
			return json(201, { connected_account_id: id, redirect_url: `${origin()}/connect/${id}?next=${encodeURIComponent(body.callback_url)}` });
		}
		if (request.method === "POST" && url.pathname === "/api/v3/__fail_deletes") {
			failDeletes = (JSON.parse(await read(request)) as { count: number }).count;
			return json(200, { ok: true });
		}
		const account = /^\/api\/v3\/connected_accounts\/([^/]+)$/.exec(url.pathname);
		if (account) {
			const id = decodeURIComponent(account[1]!);
			if (deleted.has(id) || !/^ca_\d+$/.test(id) || Number(id.slice(3)) > connections) return json(404, { error: "not found" });
			if (request.method === "DELETE") {
				if (failDeletes > 0 && failDeletes--) return json(503, { error: "unavailable" });
				deleted.add(id);
				return json(200, { success: true });
			}
			if (request.method === "GET") return json(200, { id, status: active.has(id) ? "ACTIVE" : "INITIATED" });
		}
		if (request.method === "GET" && url.pathname === "/api/v3/tools") return json(200, { items: TOOLS.filter((tool) => tool.toolkit.slug === url.searchParams.get("toolkit_slug")), next_cursor: null });
		const definition = /^\/api\/v3\/tools\/([^/]+)$/.exec(url.pathname);
		if (request.method === "GET" && definition) {
			const found = TOOLS.find((tool) => tool.slug === decodeURIComponent(definition[1]!));
			return found ? json(200, found) : json(404, { error: "unknown tool" });
		}
		const tool = /^\/api\/v3\/tools\/execute\/([^/]+)$/.exec(url.pathname);
		if (request.method === "POST" && tool) {
			const body = JSON.parse(await read(request)) as { connected_account_id: string; user_id: string; arguments: Record<string, unknown>; version?: string };
			if (!active.has(body.connected_account_id) || owners.get(body.connected_account_id) !== body.user_id) return json(200, { data: null, successful: false, error: "no active connected account for this user" });
			const definition = TOOLS.find((candidate) => candidate.slug === tool[1]);
			if (definition && body.version !== definition.version) return json(200, { data: null, successful: false, error: "tool version is required" });
			executed.push({ tool: decodeURIComponent(tool[1]!), connected_account_id: body.connected_account_id, arguments: body.arguments });
			if (tool[1] === "GMAIL_GET_PROFILE") return json(200, { data: { response_data: { emailAddress: "owner@example.com", messagesTotal: 12, threadsTotal: 8 } }, successful: true, error: null });
			return json(200, { data: { tool: decodeURIComponent(tool[1]!), echo: body.arguments }, successful: true, error: null });
		}
		return json(404, { error: "not found" });
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as { port: number };
	return { url: `http://127.0.0.1:${port}/api/v3`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}
