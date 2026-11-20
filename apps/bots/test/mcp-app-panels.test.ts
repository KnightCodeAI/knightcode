// MCP App panels: a tool that declares a panel draws it in the chat. The panel's HTML is stored once, served only from
// the sandbox origin behind a short-lived signed link, and its tool calls wait for the owner.
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import type { BotObject } from "../src/bot/bot-object.ts";
import { setModelsFactory } from "../src/bot/models.ts";
import { panelKey, sandboxOrigin } from "../src/connectors/mcp-apps.ts";
import type { UserObject } from "../src/user/user-object.ts";
import { MCP_TEST_TOKEN, PANEL_HTML } from "./emulators/mcp-server.ts";
import { fakeModels } from "./fake-model.ts";
import { signedInPrincipal } from "./helpers.ts";

afterEach(() => setModelsFactory(undefined));

const appsUrl = () => env.EMULATE_MCP_URL!.replace(/\/mcp$/, "/apps");

it("draws a tool's panel in the chat and serves it only from the sandbox origin, behind a signed link", async () => {
	setModelsFactory(() => fakeModels([{ text: "ok" }, { text: "[]" }]));
	const owner = await signedInPrincipal();
	const user = env.USER.get(env.USER.idFromName(owner.accountId));
	const added = await user.addCustomServer("Weather", appsUrl(), { kind: "token", token: MCP_TEST_TOKEN });
	expect(added.health).toMatchObject({ status: "ok", toolCount: 5 });
	const bot = env.BOT.get(env.BOT.idFromName("mcp-panel-bot"));
	await bot.claim(owner, { provider: "fake", modelId: "fake-model" });
	await bot.updateSettings(owner, { approvals: "never", appIds: ["weather"] });

	await runInDurableObject(bot, async (instance) => {
		const tools = (instance as unknown as BotObject).tools();
		// The panel-only tool is not offered to the model; the model-only one is.
		expect(tools.some((tool) => tool.name === "weather_refresh_weather")).toBe(false);
		expect(tools.some((tool) => tool.name === "weather_admin_reset")).toBe(true);
		const result = await tools.find((tool) => tool.name === "weather_show_weather")!.execute({ city: "Pune" } as never, undefined as never, undefined as never);
		expect(JSON.stringify(result.output)).toContain("Pune: 31°C");
		// A tool without a panel makes no card.
		await tools.find((tool) => tool.name === "weather_list_issues")!.execute({ repo: "o/r" } as never, undefined as never, undefined as never);
	});
	// The same panel from another bot of the account: another card, the same stored body.
	const second = env.BOT.get(env.BOT.idFromName("mcp-panel-bot-2"));
	await second.claim(owner, { provider: "fake", modelId: "fake-model" });
	await second.updateSettings(owner, { approvals: "never", appIds: ["weather"] });
	await runInDurableObject(second, async (instance) => {
		const show = (instance as unknown as BotObject).tools().find((tool) => tool.name === "weather_show_weather")!;
		expect(JSON.stringify((await show.execute({ city: "Delhi" } as never, undefined as never, undefined as never)).output)).toContain("Delhi: 31°C");
	});
	const other = (await second.history(owner)).entries.find((entry) => entry.kind === "card" && entry.card.type === "app-panel");
	const cards = (await bot.history(owner)).entries.flatMap((entry) => (entry.kind === "card" && entry.card.type === "app-panel" ? [{ id: entry.id, card: entry.card }] : []));
	expect(cards).toHaveLength(1);
	const { id, card } = cards[0]!;
	expect(card).toMatchObject({ appId: "weather", tool: "show_weather", title: expect.stringContaining("show_weather") });
	expect(card.resource).toMatch(/^[0-9a-f]{64}$/);
	expect(JSON.parse(card.input!)).toEqual({ city: "Pune" });
	expect(JSON.parse(card.result!)).toMatchObject({ structuredContent: { city: "Pune", temperature: 31 } });
	expect(other?.kind === "card" && other.card.type === "app-panel" && other.card.resource).toBe(card.resource);
	const stored = await env.FILES.list({ prefix: `panels/${owner.accountId}/` });
	expect(stored.objects.map((object) => object.key)).toEqual([panelKey(owner.accountId, card.resource)]);

	// The link is on the sandbox origin, and only that origin serves it, framed only by the app and the desktop app.
	const { url } = await bot.panelUrl(owner, id);
	expect(url.startsWith(`${sandboxOrigin("https://bots.knightcode.dev")}/panel/`)).toBe(true);
	const served = await SELF.fetch(url);
	expect(served.status).toBe(200);
	expect(await served.text()).toBe(PANEL_HTML);
	const policy = served.headers.get("content-security-policy")!;
	expect(policy).toContain("connect-src 'none'");
	expect(policy).toContain("frame-ancestors https://bots.knightcode.dev app://desktop");
	const token = url.split("/panel/")[1]!;
	const altered = `${token.slice(0, -2)}${token.endsWith("aa") ? "bb" : "aa"}`;
	expect((await SELF.fetch(`${sandboxOrigin("https://bots.knightcode.dev")}/panel/${altered}`)).status).toBe(404);
	// The sandbox origin serves nothing else: no API, no app.
	expect((await SELF.fetch(`${sandboxOrigin("https://bots.knightcode.dev")}/api/account`)).status).toBe(404);
	expect((await SELF.fetch(`${sandboxOrigin("https://bots.knightcode.dev")}/`)).status).toBe(404);
	// And the app's own origin never serves a panel.
	expect(await (await SELF.fetch(`https://bots.knightcode.dev/panel/${token}`)).text()).not.toBe(PANEL_HTML);
	// Another account cannot get a link to this bot's panel.
	const stranger = await signedInPrincipal();
	await runInDurableObject(bot, async (instance) => {
		await expect((instance as unknown as BotObject).panelUrl(stranger, id)).rejects.toThrow();
	});
});

it("sends a panel's tool call to the owner, and refuses a tool the server keeps for the model", async () => {
	setModelsFactory(() => fakeModels([{ text: "ok" }, { text: "[]" }]));
	const owner = await signedInPrincipal();
	const user = env.USER.get(env.USER.idFromName(owner.accountId));
	await user.addCustomServer("Weather", appsUrl(), { kind: "token", token: MCP_TEST_TOKEN });
	const bot = env.BOT.get(env.BOT.idFromName("mcp-panel-actions-bot"));
	await bot.claim(owner, { provider: "fake", modelId: "fake-model" });
	await bot.updateSettings(owner, { approvals: "never", appIds: ["weather"] });
	await runInDurableObject(bot, async (instance) => {
		const show = (instance as unknown as BotObject).tools().find((tool) => tool.name === "weather_show_weather")!;
		await show.execute({ city: "Pune" } as never, undefined as never, undefined as never);
	});
	const entry = (await bot.history(owner)).entries.find((candidate) => candidate.kind === "card" && candidate.card.type === "app-panel")!;
	// A panel-only tool, even a read the owner lets run on its own, waits for the owner when the panel asks.
	const asked = await bot.appAction(owner, entry.id, { name: "refresh_weather", arguments: { city: "Delhi" } });
	expect(asked.approval).toMatchObject({ state: "pending", action: { tool: "weather.refresh_weather" } });
	// Asking again for the same call while the first waits shows the same card, not a second one.
	const again = await bot.appAction(owner, entry.id, { name: "refresh_weather", arguments: { city: "Delhi" } });
	expect(again.approval?.id).toBe(asked.approval?.id);
	const other = await bot.appAction(owner, entry.id, { name: "refresh_weather", arguments: { city: "Pune" } });
	expect(other.approval?.id).not.toBe(asked.approval?.id);
	await runInDurableObject(user, async (instance) => {
		const object = instance as unknown as UserObject;
		expect(object.mcpPanelMayCall("weather", "refresh_weather")).toBe(true);
		expect(object.mcpPanelMayCall("weather", "admin_reset")).toBe(false);
		expect(object.mcpPanelMayCall("weather", "no_such_tool")).toBe(false);
	});
	await runInDurableObject(bot, async (instance) => {
		const object = instance as unknown as BotObject;
		await expect(object.appAction(owner, entry.id, { name: "admin_reset", arguments: {} })).rejects.toThrow("The panel may not call admin_reset.");
		await expect(object.appAction(owner, entry.id, "not a call")).rejects.toThrow(/may not call/);
	});
});
