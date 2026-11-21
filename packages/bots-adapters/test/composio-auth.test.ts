// Composio OAuth uses a real auth-config id and the hosted link endpoint, not a toolkit slug as a config id. Copied from the
// Worker's test/composio-auth.test.ts.
import { expect, it } from "vitest";
import { ComposioClient } from "../src/providers/integration/composio/index.ts";

it("resolves an enabled managed auth config before creating a hosted OAuth link", async () => {
	const requests: { path: string; body?: unknown }[] = [];
	const client = new ComposioClient({
		apiKey: "test-key",
		baseUrl: "https://composio.example/api/v3",
		fetch: async (input, init) => {
			const url = new URL(String(input));
			requests.push({ path: url.pathname, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
			if (url.pathname.endsWith("/auth_configs")) {
				expect(url.searchParams.get("toolkit_slug")).toBe("gmail");
				return Response.json({
					items: [
						{ id: "ac_slack", status: "ENABLED", is_composio_managed: true, toolkit: { slug: "slack" } },
						{ id: "ac_disabled", status: "DISABLED", is_composio_managed: true, toolkit: { slug: "gmail" } },
						{ id: "ac_gmail", status: "ENABLED", is_composio_managed: true, toolkit: { slug: "gmail" } },
					],
				});
			}
			if (url.pathname.endsWith("/connected_accounts/link"))
				return Response.json({ connected_account_id: "ca_gmail", redirect_url: "https://connect.example/gmail" });
			return new Response(null, { status: 404 });
		},
	});
	expect(await client.connect("gmail", "account-a", "https://bots.example/connectors/gmail")).toEqual({
		connectionId: "ca_gmail",
		redirectUrl: "https://connect.example/gmail",
	});
	expect(requests).toEqual([
		{ path: "/api/v3/auth_configs" },
		{
			path: "/api/v3/connected_accounts/link",
			body: { auth_config_id: "ac_gmail", user_id: "account-a", callback_url: "https://bots.example/connectors/gmail" },
		},
	]);
});

it("never links through another toolkit's config when Composio lists every config", async () => {
	const requests: { path: string; method: string; body?: unknown }[] = [];
	const client = new ComposioClient({
		apiKey: "test-key",
		baseUrl: "https://composio.example/api/v3",
		fetch: async (input, init) => {
			const path = new URL(String(input)).pathname;
			const method = init?.method ?? "GET";
			requests.push({ path, method, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
			if (path.endsWith("/auth_configs"))
				return Response.json(
					method === "GET"
						? { items: [{ id: "ac_gmail", status: "ENABLED", is_composio_managed: true, toolkit: { slug: "gmail" } }] }
						: { auth_config: { id: "ac_github" } },
				);
			if (path.endsWith("/connected_accounts/link"))
				return Response.json({ connected_account_id: "ca_github", redirect_url: "https://connect.example/github" });
			return new Response(null, { status: 404 });
		},
	});
	await client.connect("github_mcp", "account-a", "https://bots.example/return");
	expect(requests[1]).toMatchObject({ method: "POST", body: { toolkit: { slug: "github_mcp" } } });
	expect(requests[2]?.body).toMatchObject({ auth_config_id: "ac_github" });
});

it("creates a managed auth config when the project has none for the toolkit", async () => {
	const requests: { path: string; method: string; body?: unknown }[] = [];
	const client = new ComposioClient({
		apiKey: "test-key",
		baseUrl: "https://composio.example/api/v3",
		fetch: async (input, init) => {
			const path = new URL(String(input)).pathname;
			const method = init?.method ?? "GET";
			requests.push({ path, method, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
			if (path.endsWith("/auth_configs"))
				return Response.json(method === "GET" ? { items: [] } : { auth_config: { id: "ac_new" } });
			if (path.endsWith("/connected_accounts/link"))
				return Response.json({ connected_account_id: "ca_new", redirect_url: "https://connect.example/new" });
			return new Response(null, { status: 404 });
		},
	});
	expect((await client.connect("gmail", "account-a", "https://bots.example/return")).connectionId).toBe("ca_new");
	expect(requests[1]).toEqual({
		path: "/api/v3/auth_configs",
		method: "POST",
		body: { toolkit: { slug: "gmail" }, auth_config: { type: "use_composio_managed_auth" } },
	});
	expect(requests[2]?.body).toEqual({
		auth_config_id: "ac_new",
		user_id: "account-a",
		callback_url: "https://bots.example/return",
	});
});
