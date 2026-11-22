// Helpers and the management tools, the pure parts: a long list of bots in pages, a helper's preset, the tools a helper
// never gets, and the profile tool pointing to the instructions tool. From the Worker's team.test.ts ("pages a long
// list of bots", the helper half of "offers the management tools", "points from the profile tool") and
// plugin-parts.test.ts's helper preset case; the bot object's tool list became the tools as the bot's extension holds
// them.
import type { ToolRegistration } from "@knightcode/durable";
import { expect, it } from "vitest";
import { messageBotTool } from "../src/groups/message-bot.ts";
import { botsPage, FLEET_TOOL_NAMES, type FleetDeps, fleetTools } from "../src/groups/fleet.ts";
import { HELPER_EXCLUDED, helperTask, helperTools, startHelperTool } from "../src/groups/helpers.ts";

/** Management tools over deps no test case calls. */
const fleet = () =>
	fleetTools(new Proxy({}, { get: () => () => Promise.reject(new Error("not called")) }) as FleetDeps);

it("pages a long list of bots and says when there are more", () => {
	const bots = Array.from({ length: 30 }, (_, index) => ({
		id: `b${index}`,
		name: `Bot ${index}`,
		purpose: "",
		managed: index === 0,
		...(index === 0 ? { instructions: "y".repeat(500), instructionsVersion: 1 } : {}),
	}));
	const first = botsPage(bots);
	expect(first.bots).toHaveLength(25);
	expect(first.more).toBe("Showing bots 1-25 of 30. Call list_bots with offset 25 for the rest.");
	expect(first.bots[0]).toMatchObject({ instructionsLength: 500 });
	expect(first.note).toMatch(/botId/);
	const rest = botsPage(bots, 25);
	expect(rest.bots.map((bot) => bot.id)).toEqual(["b25", "b26", "b27", "b28", "b29"]);
	expect(rest.more).toBeUndefined();
});

it("gives a helper its preset's instructions, and names the presets when the one asked for is not there", () => {
	const presets = [{ name: "test-writer", description: "Writes tests", instructions: "You write focused tests." }];
	expect(helperTask("Cover the parser", undefined, presets)).toEqual({ task: "Cover the parser" });
	expect(helperTask("Cover the parser", " Test-Writer ", presets)).toEqual({
		task: 'You are working as the "test-writer" helper. Follow these instructions for the task below.\n\nYou write focused tests.\n\nYour task:\nCover the parser',
	});
	expect(helperTask("x", "designer", presets)).toEqual({
		error: 'There is no helper preset "designer". The presets are: test-writer.',
	});
	expect(helperTask("x", "designer", [])).toEqual({
		error: "There are no helper presets. Start the helper with a task alone.",
	});
});

it("never gives a helper the management tools or message_bot", () => {
	expect(HELPER_EXCLUDED.has("replace_instructions")).toBe(true);
	const message = messageBotTool({
		directory: { bots: async () => [] },
		hop: () => 0,
		send: async () => ({ ok: true, id: "m" }),
	});
	const helper = startHelperTool({ tools: () => [], inherit: async () => {} });
	const tools = [...fleet(), message, helper] as ToolRegistration[];
	expect(tools.map((tool) => tool.name)).toEqual(expect.arrayContaining([...FLEET_TOOL_NAMES]));
	const helperNames = helperTools(tools).map((tool) => tool.name);
	for (const name of [...FLEET_TOOL_NAMES, "message_bot", "start_helper"]) expect(helperNames).not.toContain(name);
});

it("points from the profile tool to the instructions tool, which a search may not have loaded", () => {
	expect(fleet().find((tool) => tool.name === "edit_bot_profile")?.description).toContain("replace_instructions");
});
