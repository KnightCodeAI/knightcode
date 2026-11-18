// The security log: what was added, used, connected and changed, newest first, and never a secret's value.
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { expect, it } from "vitest";
import { featuredFirst } from "../src/connectors/catalog.ts";
import type { UserObject } from "../src/user/user-object.ts";
import { MCP_TEST_TOKEN } from "./emulators/mcp-server.ts";

it("records credentials, servers and approval changes in words, without values", async () => {
	const stub = env.USER.get(env.USER.idFromName("acct-security-log"));
	await runInDurableObject(stub, async (instance) => {
		const user = instance as unknown as UserObject;
		const item = await user.vaultPut({ kind: "api", name: "Billing API", origin: "https://api.example.com", injection: "bearer", value: "sk_live_never_logged" });
		await user.vaultReveal(item.id, "inject");
		user.vaultDelete(item.id);
		await user.addCustomServer("Issues", env.EMULATE_MCP_URL!, { kind: "token", token: MCP_TEST_TOKEN });
		await user.removeCustomServer("issues");
		user.updateApprovalSettings({ mode: "auto", block: [{ id: "r1", kind: "site", value: "https://bank.example.com" }] });
		user.updateApprovalSettings({ block: [] });

		const texts = user.securityEvents().map((event) => `${event.kind}: ${event.text}`);
		// Newest first.
		expect(texts).toEqual([
			"approvals: Removed https://bank.example.com from Block",
			"approvals: Added https://bank.example.com to Block",
			"approvals: Approval mode changed from Ask to Auto-Review",
			"app: Disconnected Issues",
			"app: Removed your server Issues",
			"app: Connected Issues",
			expect.stringMatching(/^app: Added your server Issues \(/),
			"vault: Removed the API credential Billing API",
			"vault: A bot used the API credential Billing API",
			"vault: Added the API credential Billing API for https://api.example.com",
		]);
		expect(JSON.stringify(user.securityEvents())).not.toMatch(/sk_live_never_logged|mcp-test-token/);
	});
	// Only the signed-in owner reads it.
	expect((await SELF.fetch("https://bots.knightcode.dev/api/security-events")).status).toBe(401);
});

it("records a provider key being removed as well as added, and nothing when there was none", async () => {
	const stub = env.USER.get(env.USER.idFromName("acct-security-log-provider"));
	await runInDurableObject(stub, async (instance) => {
		const user = instance as unknown as UserObject;
		await user.connectApiKey("cerebras", "csk-never-logged");
		await user.credentialDelete("cerebras");
		await user.credentialDelete("cerebras");
		expect(user.securityEvents().map((event) => `${event.kind}: ${event.text}`)).toEqual([
			"provider: Disconnected cerebras",
			"provider: Connected cerebras with an API key",
		]);
		expect(JSON.stringify(user.securityEvents())).not.toContain("csk-never-logged");
	});
});

it("offers the apps most people connect first, then the rest as they were", () => {
	const entry = (id: string) => ({ id, name: id, maker: id, category: "developer" as const, icon: "", description: "", auth: "none" as const, skills: [], permissions: { reads: "auto" as const, writes: "approval" as const, tools: {} } });
	expect(featuredFirst(["0codekit", "abstract", "notion", "google-calendar", "zeta", "gmail"].map(entry)).map((item) => item.id)).toEqual([
		"gmail",
		"google-calendar",
		"notion",
		"0codekit",
		"abstract",
		"zeta",
	]);
});

it("keeps one rule per tool or site on an approval list", async () => {
	const stub = env.USER.get(env.USER.idFromName("acct-rules-once"));
	await runInDurableObject(stub, async (instance) => {
		const user = instance as unknown as UserObject;
		const rule = (id: string) => ({ id, kind: "tool" as const, value: "computer.use" });
		user.updateApprovalSettings({ allow: [rule("a")] });
		const after = user.updateApprovalSettings({ allow: [...user.approvalSettings().allow, rule("b")] });
		expect(after.allow.map((r) => r.id)).toEqual(["a"]);
	});
});
