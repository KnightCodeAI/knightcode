// Connected Composio tools are discoverable by the bot and obey app access, permissions and approval before execution.
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import type { BotObject } from "../src/bot/bot-object.ts";
import { setModelsFactory } from "../src/bot/models.ts";
import { DEFAULT_PERMISSIONS } from "../src/connectors/permissions.ts";
import { ComposioClient } from "../src/connectors/composio.ts";
import { composioTools } from "../src/connectors/composio-tools.ts";
import { fakeModels } from "./fake-model.ts";
import { signedInPrincipal } from "./helpers.ts";

const setup = async (id: string, approvals: "never" | "ask" = "never") => {
	setModelsFactory(() => fakeModels([{ text: "Profile received." }, { text: "[]" }]));
	const owner = await signedInPrincipal();
	const bot = env.BOT.get(env.BOT.idFromName(id));
	const user = env.USER.get(env.USER.idFromName(owner.accountId));
	const started = await user.connectApp("gmail", { skills: false });
	await fetch(`${started.authorizeUrl}&allow=1`, { redirect: "manual" });
	await user.catalog();
	await bot.claim(owner, { provider: "fake", modelId: "fake-model" });
	await bot.updateSettings(owner, { approvals, appIds: ["gmail"] });
	return { bot, user, owner };
};

const realFetch = globalThis.fetch;
afterEach(() => {
	setModelsFactory(undefined);
	globalThis.fetch = realFetch;
	vi.restoreAllMocks();
});

it("registers Gmail tools behind tool search and returns a real profile result", async () => {
	const { bot } = await setup("composio-profile");
	await runInDurableObject(bot, async (instance) => {
		const object = instance as unknown as BotObject;
		const tool = object.tools().find((candidate) => candidate.name === "GMAIL_GET_PROFILE");
		expect(tool).toBeDefined();
		expect(tool?.deferred).toBe(true);
		const result = await tool!.execute({ user_id: "me" } as never, undefined as never, undefined as never);
		expect(result.isError).not.toBe(true);
		expect(JSON.stringify(result.output)).toContain("owner@example.com");
		expect(JSON.stringify(result.output)).not.toContain(env.COMPOSIO_API_KEY);
	});
});

it("a bot on Default follows the account's approval mode", async () => {
	const { bot, user, owner } = await setup("composio-default-mode");
	await bot.updateSettings(owner, { approvals: "default" });
	await user.updateApprovalSettings({ mode: "never" });
	await runInDurableObject(bot, async (instance) => {
		const tool = (instance as unknown as BotObject).tools().find((candidate) => candidate.name === "GMAIL_GET_PROFILE")!;
		const result = await tool.execute({ user_id: "me" } as never, undefined as never, undefined as never);
		// Never ask on the account: the read runs, with no card.
		expect(JSON.stringify(result.output)).toContain("owner@example.com");
		expect((instance as unknown as BotObject).pendingApprovals(owner)).toEqual([]);
	});
});

it("Auto-Review judges an action against the owner's own words", async () => {
	const { bot, user, owner } = await setup("composio-auto-review", "ask");
	const models = fakeModels([{ text: "On it." }, { text: "PASS" }, { text: "[]" }]);
	const asked: string[] = [];
	const complete = models.completeSimple.bind(models);
	models.completeSimple = (model, context, options) => {
		asked.push(JSON.stringify(context.messages));
		return complete(model, context, options);
	};
	setModelsFactory(() => models);
	await bot.updateSettings(owner, { approvals: "auto" });
	await user.updateApprovalSettings({ reviewer: { provider: "fake", modelId: "fake-model" } });
	await bot.submit(owner, "Please check which address my Gmail uses", "r-auto");
	await runInDurableObject(bot, async (instance) => {
		const tool = (instance as unknown as BotObject).tools().find((candidate) => candidate.name === "GMAIL_GET_PROFILE")!;
		await tool.execute({ user_id: "me" } as never, undefined as never, undefined as never);
	});
	expect(asked.some((messages) => messages.includes("Please check which address my Gmail uses"))).toBe(true);
});

it("discovers a different selected toolkit without a production tool-name list", async () => {
	const { bot, user, owner } = await setup("composio-dynamic");
	const started = await user.connectApp("workday", { skills: false });
	await fetch(`${started.authorizeUrl}&allow=1`, { redirect: "manual" });
	await user.catalog();
	await bot.updateSettings(owner, { appIds: ["workday"] });
	await runInDurableObject(bot, async (instance) => {
		const tools = (instance as unknown as BotObject).tools();
		expect(tools.some((tool) => tool.name === "GMAIL_GET_PROFILE")).toBe(false);
		const tool = tools.find((candidate) => candidate.name === "WORKDAY_LIST_WORKERS")!;
		const result = await tool.execute({ limit: 1 } as never, undefined as never, undefined as never);
		expect(result.isError).not.toBe(true);
		expect(JSON.stringify(result.output)).toContain("WORKDAY_LIST_WORKERS");
	});
});

it("does not fail tool installation when Composio discovery is unavailable", async () => {
	const { owner } = await setup("composio-unavailable");
	globalThis.fetch = async (input, init) => String(input).startsWith("https://unavailable.example/") ? new Response(null, { status: 503 }) : realFetch(input, init);
	vi.spyOn(console, "error").mockImplementation(() => {});
	const tools = await composioTools({
		env: { ...env, COMPOSIO_BASE_URL: "https://unavailable.example/api/v3" },
		accountId: owner.accountId,
		appIds: () => ["gmail"],
		gate: async () => ({ decision: "refuse", reason: "unused" }),
		takeResult: () => undefined,
	});
	expect(tools).toEqual([]);
});

it("asks before a Gmail write even when the bot's mode is Never ask", async () => {
	const { bot, owner } = await setup("composio-write");
	await runInDurableObject(bot, async (instance) => {
		const object = instance as unknown as BotObject;
		const tool = object.tools().find((candidate) => candidate.name === "GMAIL_SEND_EMAIL");
		expect(tool).toBeDefined();
		const result = await tool!.execute({ to: "team@example.com" } as never, undefined as never, undefined as never);
		expect(JSON.stringify(result.output)).toMatch(/approval/i);
	});
	const approvals = await bot.pendingApprovals(owner);
	expect(approvals).toHaveLength(1);
	expect(approvals[0]?.action.tool).toBe("gmail.GMAIL_SEND_EMAIL");
});

it("rechecks the connector's blocked tools instead of trusting registration-time permissions", async () => {
	const { bot, user } = await setup("composio-blocked");
	await user.updateConnection("gmail", { permissions: { ...DEFAULT_PERMISSIONS, tools: { GMAIL_GET_PROFILE: "blocked" } } });
	await runInDurableObject(bot, async (instance) => {
		const tool = (instance as unknown as BotObject).tools().find((candidate) => candidate.name === "GMAIL_GET_PROFILE")!;
		const result = await tool.execute({ user_id: "me" } as never, undefined as never, undefined as never);
		expect(result.isError).toBe(true);
		expect(JSON.stringify(result.output)).toMatch(/blocked/i);
	});
});

it("does not run a cached tool after the owner removes this bot's app access", async () => {
	const { bot, owner } = await setup("composio-access");
	await runInDurableObject(bot, async (instance) => {
		const object = instance as unknown as BotObject;
		const tool = object.tools().find((candidate) => candidate.name === "GMAIL_GET_PROFILE")!;
		await object.updateSettings(owner, { appIds: [] });
		const result = await tool.execute({ user_id: "me" } as never, undefined as never, undefined as never);
		expect(result.isError).toBe(true);
		expect(JSON.stringify(result.output)).toMatch(/access/i);
	});
});

it("uses the newest authorized connection after an older connection expires", async () => {
	const { bot, user, owner } = await setup("composio-reconnected");
	const previous = await env.DB.prepare("SELECT connected_account_id AS id FROM composio_accounts WHERE account_id = ? AND app_id = 'gmail'")
		.bind(owner.accountId).first<{ id: string }>();
	const client = new ComposioClient({ apiKey: env.COMPOSIO_API_KEY!, baseUrl: env.COMPOSIO_BASE_URL });
	await client.deleteConnection(previous!.id);
	const started = await user.connectApp("gmail", { skills: false });
	expect(started.entry.connection?.status).toBe("reconnect");
	await fetch(`${started.authorizeUrl}&allow=1`, { redirect: "manual" });
	await user.catalog();
	await runInDurableObject(bot, async (instance) => {
		const tool = (instance as unknown as BotObject).tools().find((candidate) => candidate.name === "GMAIL_GET_PROFILE")!;
		const result = await tool.execute({ user_id: "me" } as never, undefined as never, undefined as never);
		expect(result.isError).not.toBe(true);
		expect(JSON.stringify(result.output)).toContain("owner@example.com");
	});
});

it("never resends a connector write after a lost execution response", async () => {
	const { bot, owner } = await setup("composio-unknown");
	await runInDurableObject(bot, async (instance) => {
		const tool = (instance as unknown as BotObject).tools().find((candidate) => candidate.name === "GMAIL_SEND_EMAIL")!;
		await tool.execute({ to: "team@example.com" } as never, undefined as never, undefined as never);
	});
	const approval = (await bot.pendingApprovals(owner))[0]!;
	let sent = 0;
	globalThis.fetch = async (input, init) => {
		if (String(input) === `${env.COMPOSIO_BASE_URL}/tools/execute/GMAIL_SEND_EMAIL`) {
			sent++;
			throw new Error("connection lost after accepting the write");
		}
		return realFetch(input, init);
	};
	await bot.answerApproval(owner, approval.id, "allow");
	await runInDurableObject(bot, async (instance, state) => {
		const action = state.storage.sql.exec<{ id: string; state: string }>("SELECT id, state FROM actions WHERE json_extract(intent, '$.tool') = 'gmail.GMAIL_SEND_EMAIL'").one();
		expect(action.state).toBe("unknown");
		expect(await (instance as unknown as BotObject).deliverAction(action.id)).toBe("unknown");
	});
	expect(sent).toBe(1);
});

it("delivers an approved profile once and resumes the bot with its result", async () => {
	const { bot, owner } = await setup("composio-approved", "ask");
	await runInDurableObject(bot, async (instance) => {
		const tool = (instance as unknown as BotObject).tools().find((candidate) => candidate.name === "GMAIL_GET_PROFILE")!;
		await tool.execute({ user_id: "me" } as never, undefined as never, undefined as never);
	});
	const approval = (await bot.pendingApprovals(owner))[0]!;
	expect(approval.action.tool).toBe("gmail.GMAIL_GET_PROFILE");
	expect(await bot.answerApproval(owner, approval.id, "allow")).toBe("ok");
	expect(await bot.answerApproval(owner, approval.id, "allow")).not.toBe("ok");
	// The result goes to the bot, which answers from it; the owner sees the card and the answer, not the raw data.
	let shown = "";
	for (let tries = 0; tries < 200 && !shown.includes("Profile received."); tries++) {
		await new Promise((resolve) => setTimeout(resolve, 25));
		shown = JSON.stringify((await bot.history(owner)).entries);
	}
	expect(shown).toContain("Profile received.");
	expect(shown).not.toContain("The approved tool");
});
