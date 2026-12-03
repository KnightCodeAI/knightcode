// What a bot starts with and knows: the owner's other bots by name in its prompt, preparation and skill suggestions on,
// and the apps it uses following the account's connections unless the owner switched one off for it.
import { expect, it } from "vitest";
import { appsOffAfter } from "../src/bots/bots.ts";
import { teamText } from "../src/groups/message-bot.ts";

it("lists the owner's other bots by name and purpose for message_bot, or nothing when there are none", () => {
	expect(teamText([])).toBeUndefined();
	const text = teamText([
		{ name: "Researcher", purpose: "Researches competitors and markets" },
		{ name: "Inbox", purpose: "" },
	])!;
	expect(text).toContain("message_bot");
	expect(text).toContain("- Researcher: Researches competitors and markets");
	expect(text.split("\n").at(-1)).toBe("- Inbox");
});

it("remembers a connected app the owner switched off, forgets it once switched back on, and ignores a removed one", () => {
	const connected = ["gmail", "github", "slack"];
	// Gmail switched off: it is remembered, so connecting it again does not give it back.
	expect(appsOffAfter({ appIds: ["gmail", "github"] }, ["github"], connected)).toEqual(["gmail"]);
	// Switched back on: no longer off.
	expect(appsOffAfter({ appIds: ["github"], appsOff: ["gmail"] }, ["github", "gmail"], connected)).toEqual([]);
	// A custom server taken out because it was removed is not connected: not recorded as switched off.
	expect(appsOffAfter({ appIds: ["github", "my-server"] }, ["github"], connected)).toEqual([]);
	// Others already off stay off.
	expect(appsOffAfter({ appIds: ["github"], appsOff: ["slack"] }, ["github"], connected)).toEqual(["slack"]);
});
