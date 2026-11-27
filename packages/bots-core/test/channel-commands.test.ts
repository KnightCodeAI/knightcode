// The owner's chat-app commands: which messages are commands, and what /status says.
import { expect, it } from "vitest";
import { channelCommand, statusText } from "../src/channels/commands.ts";

it("reads a whole message as a command, also addressed to the bot in a group, and nothing else", () => {
	expect(channelCommand("/status")).toBe("status");
	expect(channelCommand("  /STOP ")).toBe("stop");
	expect(channelCommand("/help@KnightBot")).toBe("help");
	expect(channelCommand("/pause")).toBe("pause");
	expect(channelCommand("/Resume@KnightBot")).toBe("resume");
	for (const text of ["/stop now", "please /stop", "/start", "status", "/stopper", ""])
		expect(channelCommand(text), text).toBeUndefined();
});

it("says whether the bot works, what waits for the owner and where, and its open work", () => {
	expect(statusText({ name: "Ava", working: false, waiting: 0, openWork: [], where: "https://x/bots/b" })).toBe(
		"Ava is idle.",
	);
	expect(
		statusText({ name: "Ava", working: false, paused: true, waiting: 0, openWork: [], where: "https://x/bots/b" }),
	).toBe("Ava is paused.");
	const busy = statusText({
		name: "Ava",
		working: true,
		waiting: 2,
		openWork: ["one", "two", "three", "four", "five", "six", "seven"],
		where: "https://x/bots/b",
	});
	expect(busy.split("\n")).toEqual([
		"Ava is working.",
		"2 cards wait for you in KnightCode Bots: https://x/bots/b",
		"Open work:",
		"- one",
		"- two",
		"- three",
		"- four",
		"- five",
		"…and 2 more",
	]);
});
