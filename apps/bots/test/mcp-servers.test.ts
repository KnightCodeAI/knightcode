// A user's own MCP server: added with a sign-in, checked, offered to bots under the app's permissions, and removed.
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import type { BotObject } from "../src/bot/bot-object.ts";
import { setModelsFactory } from "../src/bot/models.ts";
import { MCP_TEST_TOKEN } from "./emulators/mcp-server.ts";
import { fakeModels } from "./fake-model.ts";
import type { UserObject } from "../src/user/user-object.ts";
import { signedInPrincipal } from "./helpers.ts";
import { cleanSchema } from "../src/connectors/mcp-servers.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
	setModelsFactory(undefined);
	globalThis.fetch = realFetch;
});

const url = () => env.EMULATE_MCP_URL!;

it("adds a server with a token, lists its tools, and refuses a wrong token without saving anything", async () => {
	const stub = env.USER.get(env.USER.idFromName("acct-own-server"));
	// Inside the object: a refusal thrown across the stub would also surface as an unhandled remote error.
	await runInDurableObject(stub, async (instance) => {
		const user = instance as unknown as UserObject;
		await expect(user.addCustomServer("Issues", url(), { kind: "token", token: "wrong" })).rejects.toThrow(/refused the sign-in/);
		expect((await user.catalog()).some((entry) => entry.id === "issues")).toBe(false);

		const entry = await user.addCustomServer("Issues", url(), { kind: "token", token: MCP_TEST_TOKEN });
		expect(entry).toMatchObject({ id: "issues", custom: true, url: url(), connection: { status: "connected" }, health: { status: "ok", toolCount: 2 } });
		expect(entry.tools).toEqual([
			{ name: "list_issues", description: "List open issues in a repository.", read: true },
			{ name: "create_issue", description: "Open an issue.", read: false },
		]);
		// Nothing secret in what the client gets.
		expect(JSON.stringify(await user.catalog())).not.toContain(MCP_TEST_TOKEN);

		// Reads run under review, writes wait for the owner; an unknown tool is never called.
		expect(user.mcpPermission("issues", "list_issues")).toBe("auto");
		expect(user.mcpPermission("issues", "create_issue")).toBe("approval");
		expect(user.mcpPermission("issues", "drop_everything")).toBe("blocked");
		expect((await user.mcpCall("issues", "list_issues", { repo: "owner/repo" }, "automatic")).text).toContain("First issue in owner/repo");
		await expect(user.mcpCall("issues", "create_issue", { repo: "owner/repo", title: "T" }, "automatic")).rejects.toThrow(/approval/);
		expect((await user.mcpCall("issues", "create_issue", { repo: "owner/repo", title: "T" }, "approved")).text).toContain('Opened "T"');

		await user.updateConnection("issues", { permissions: { reads: "blocked", writes: "approval", tools: {} } });
		await expect(user.mcpCall("issues", "list_issues", { repo: "owner/repo" }, "automatic")).rejects.toThrow(/blocked/);

		await user.removeCustomServer("issues");
		expect((await user.catalog()).some((entry) => entry.id === "issues")).toBe(false);
		expect(user.mcpPermission("issues", "list_issues")).toBeUndefined();
		// A shipped server is not the user's to remove.
		await expect(user.removeCustomServer("notion")).rejects.toThrow(/own servers/);
	});
});

it("tests a server before adding it, and takes the token in a named header", async () => {
	const user = env.USER.get(env.USER.idFromName("acct-test-server"));
	expect(await user.testServer(url(), { kind: "none" })).toMatchObject({ ok: false, needsSignIn: true });
	expect(await user.testServer(url(), { kind: "token", token: MCP_TEST_TOKEN })).toEqual({ ok: true, tools: ["list_issues", "create_issue"] });
	expect(await user.testServer(url(), { kind: "header", header: "Authorization", token: `Bearer ${MCP_TEST_TOKEN}` })).toMatchObject({ ok: true });
	// Addresses that are not public https, and headers that would redirect the request, are refused.
	expect(await user.testServer("http://example.com/mcp", { kind: "none" })).toMatchObject({ ok: false, error: expect.stringMatching(/https/) });
	expect(await user.testServer("https://10.0.0.8/mcp", { kind: "none" })).toMatchObject({ ok: false, error: expect.stringMatching(/private/) });
	expect(await user.testServer(url(), { kind: "header", header: "Host", token: "x" })).toMatchObject({ ok: false, error: expect.stringMatching(/header name/) });
	expect((await user.catalog()).some((entry) => entry.custom)).toBe(false);
});

it("offers a connected server's tools to a bot that has the app, through the approval gate", async () => {
	setModelsFactory(() => fakeModels([{ text: "ok" }, { text: "[]" }]));
	const owner = await signedInPrincipal();
	const user = env.USER.get(env.USER.idFromName(owner.accountId));
	await user.addCustomServer("Issues", url(), { kind: "token", token: MCP_TEST_TOKEN });
	const bot = env.BOT.get(env.BOT.idFromName("mcp-own-server-bot"));
	await bot.claim(owner, { provider: "fake", modelId: "fake-model" });
	await bot.updateSettings(owner, { approvals: "never", appIds: ["issues"] });
	await runInDurableObject(bot, async (instance) => {
		const object = instance as unknown as BotObject;
		const read = object.tools().find((tool) => tool.name === "issues_list_issues");
		expect(read?.deferred).toBe(true);
		const result = await read!.execute({ repo: "owner/repo" } as never, undefined as never, undefined as never);
		expect(result.isError).not.toBe(true);
		expect(JSON.stringify(result.output)).toContain("First issue in owner/repo");
		// A write waits for the owner even when the bot never asks: the app's permission says so.
		const write = object.tools().find((tool) => tool.name === "issues_create_issue")!;
		const waiting = await write.execute({ repo: "owner/repo", title: "T" } as never, undefined as never, undefined as never);
		expect(JSON.stringify(waiting.output)).toContain("Waiting for the owner's approval");
	});
});

/** A server that signs in with OAuth: discovery, client registration, PKCE and a token, all on one made-up host. */
function oauthServer() {
	const seen: { register?: Record<string, unknown>; token?: URLSearchParams } = {};
	const origin = "https://oauth.example";
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input as RequestInfo, init);
		const { pathname, hostname } = new URL(request.url);
		if (hostname === "cloudflare-dns.com") return Response.json({ Answer: [{ type: 1, data: "93.184.216.34" }] });
		if (hostname !== "oauth.example") return realFetch(input as RequestInfo, init);
		if (pathname.startsWith("/.well-known/oauth-protected-resource"))
			return Response.json({ resource: `${origin}/mcp`, authorization_servers: [origin] });
		if (pathname.startsWith("/.well-known/oauth-authorization-server"))
			return Response.json({
				issuer: origin,
				authorization_endpoint: `${origin}/authorize`,
				token_endpoint: `${origin}/token`,
				registration_endpoint: `${origin}/register`,
				response_types_supported: ["code"],
				code_challenge_methods_supported: ["S256"],
			});
		if (pathname === "/register") {
			seen.register = (await request.json()) as Record<string, unknown>;
			return Response.json({ ...seen.register, client_id: "client-1" }, { status: 201 });
		}
		if (pathname === "/token") {
			seen.token = new URLSearchParams(await request.text());
			return Response.json({ access_token: "access-1", token_type: "Bearer", expires_in: 3600, refresh_token: "refresh-1" });
		}
		if (pathname === "/mcp") {
			if (request.headers.get("authorization") !== "Bearer access-1")
				return new Response(null, { status: 401, headers: { "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"` } });
			const message = (await request.json()) as { id?: number; method: string; params?: { protocolVersion?: string } };
			if (message.id === undefined) return new Response(null, { status: 202 });
			const result =
				message.method === "initialize"
					? { protocolVersion: message.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "oauth-test", version: "1" } }
					: message.method === "tools/list"
						? { tools: [{ name: "whoami", description: "Who is signed in.", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } }] }
						: { content: [{ type: "text", text: "signed in as owner" }] };
			return Response.json({ jsonrpc: "2.0", id: message.id, result });
		}
		return new Response("not found", { status: 404 });
	}) as typeof fetch;
	return seen;
}

it("signs in to an OAuth server: the sign-in page first, connected only after the code comes back", async () => {
	const seen = oauthServer();
	const user = env.USER.get(env.USER.idFromName("acct-oauth-server"));
	await runInDurableObject(user, async (instance) => {
		const object = instance as unknown as UserObject;
		expect(await object.testServer("https://oauth.example/mcp", { kind: "none" })).toMatchObject({ ok: false, needsSignIn: true });
		expect(await object.testServer("https://oauth.example/mcp", { kind: "oauth" })).toEqual({ ok: true, tools: [], needsSignIn: true });
		const added = await object.addCustomServer("Team hub", "https://oauth.example/mcp", { kind: "oauth" });
		expect(added.connection).toBeUndefined();

		const started = await object.connectApp("team-hub", { skills: false });
		const page = new URL(started.authorizeUrl!);
		expect(page.origin + page.pathname).toBe("https://oauth.example/authorize");
		expect(page.searchParams.get("client_id")).toBe("client-1");
		expect(page.searchParams.get("code_challenge_method")).toBe("S256");
		expect(page.searchParams.get("redirect_uri")).toBe("https://bots.knightcode.dev/api/mcp/callback");
		expect(seen.register?.client_name).toBe("KnightCode Bots");
		// Opening the sign-in page is not a connection.
		expect(started.entry.connection?.status).toBe("reconnect");
		expect(object.mcpPermission("team-hub", "whoami")).toBeUndefined();

		const state = page.searchParams.get("state")!;
		await expect(object.finishServerSignIn("someone-elses-state", "code-1")).rejects.toThrow(/expired/);
		expect(await object.finishServerSignIn(state, "code-1")).toBe("team-hub");
		expect(seen.token?.get("code")).toBe("code-1");
		expect(seen.token?.get("code_verifier")).toBeTruthy();
		// The state is spent.
		await expect(object.finishServerSignIn(state, "code-1")).rejects.toThrow(/expired/);

		const entry = (await object.catalog()).find((candidate) => candidate.id === "team-hub")!;
		expect(entry).toMatchObject({ connection: { status: "connected" }, health: { status: "ok", toolCount: 1 } });
		expect((await object.mcpCall("team-hub", "whoami", {}, "automatic")).text).toBe("signed in as owner");
		expect(JSON.stringify(entry)).not.toContain("access-1");

		// Disconnecting forgets the tokens but keeps the server, so it can be connected again.
		await object.disconnectApp("team-hub");
		const after = (await object.catalog()).find((candidate) => candidate.id === "team-hub")!;
		expect(after.connection).toBeUndefined();
		expect(after.custom).toBe(true);

		// A sign-in started, then disconnected while its page was still open: finishing that page later says it
		// expired, instead of failing deep in the token exchange on the sign-in that disconnecting forgot.
		const again = new URL((await object.connectApp("team-hub", { skills: false })).authorizeUrl!);
		await object.disconnectApp("team-hub");
		await expect(object.finishServerSignIn(again.searchParams.get("state")!, "code-2")).rejects.toThrow("This sign-in has expired. Start it again.");
		expect((await object.catalog()).find((candidate) => candidate.id === "team-hub")!.connection).toBeUndefined();
	});
});

it("drops regex patterns JavaScript cannot compile from a server's schemas, and keeps the rest", () => {
	const schema = {
		type: "object",
		properties: {
			id: { type: "string", pattern: "^(?i)[a-z]+$", minLength: 2 },
			code: { type: "string", pattern: "^[A-Z]{3}$" },
			count: { type: "integer", minimum: 1, maximum: 10 },
			tags: { type: "object", patternProperties: { "(?<!x)y": { type: "string" }, "[[": { type: "number" } } },
		},
		required: ["id"],
	};
	expect(cleanSchema(schema)).toEqual({
		type: "object",
		properties: {
			id: { type: "string", minLength: 2 },
			code: { type: "string", pattern: "^[A-Z]{3}$" },
			count: { type: "integer", minimum: 1, maximum: 10 },
			tags: { type: "object", patternProperties: { "(?<!x)y": { type: "string" } } },
		},
		required: ["id"],
	});
});
