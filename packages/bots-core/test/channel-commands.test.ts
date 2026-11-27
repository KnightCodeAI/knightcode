// The owner's chat-app commands: which messages are commands, and what /status says.
import { expect, it } from "vitest";
import { channelCommand, memoryText, statusText, usageText } from "../src/channels/commands.ts";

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

it("says the bot's model use this month, and lists what it remembers with what waits", () => {
	const usage = { name: "Ava", month: "November 2026", where: "https://x/usage" };
	expect(usageText({ ...usage, runs: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 })).toBe(
		"Ava has not used a model in November 2026.",
	);
	expect(
		usageText({ ...usage, runs: 12, inputTokens: 1_234_567, outputTokens: 8_900, costUsd: 0.4567 }).split("\n"),
	).toEqual([
		"Ava in November 2026: 12 runs, 1.2M tokens read, 9k written, $0.46 at your providers' prices.",
		"Details: https://x/usage",
	]);
	const notes = Array.from({ length: 12 }, (_, i) => ({ name: `n${i}`, description: `d${i}` }));
	const memory = memoryText({ name: "Ava", notes, waiting: 2, where: "https://x/bots/b/memory" }).split("\n");
	expect(memory[0]).toBe("Ava remembers (12):");
	expect(memory).toContain("…and 2 more");
	expect(memory).toContain("2 notes wait for your OK (written after reading outside text).");
	expect(memory.at(-1)).toBe("Change or forget them in the bot's Memory: https://x/bots/b/memory");
	expect(memoryText({ name: "Ava", notes: [], waiting: 0, where: "w" }).split("\n")[0]).toBe(
		"Ava remembers nothing yet.",
	);
	expect(channelCommand("/usage")).toBe("usage");
	expect(channelCommand("/Memory@KnightBot")).toBe("memory");
});
