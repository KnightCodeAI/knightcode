// Group chats, the pure parts: who a message addresses, and a member handing the next step to another. From the
// Worker's group-handoff.test.ts, unchanged apart from the imports, and the addressing half of team.test.ts's group case.
import { expect, it } from "vitest";
import { addressees, handoffTarget, splitHandoff } from "../src/groups/turns.ts";

const members = [
	{ id: "nova-1", name: "Nova" },
	{ id: "finley-2", name: "Finley" },
];

it("reads a handoff only from the reply's last line", () => {
	expect(splitHandoff("Draft is ready.\nHANDOFF: Finley")).toEqual({ reply: "Draft is ready.", handoff: "Finley" });
	expect(splitHandoff("Draft is ready.\n\nhandoff: @finley.")).toEqual({ reply: "Draft is ready.", handoff: "finley" });
	expect(splitHandoff("HANDOFF: Finley")).toEqual({ reply: "", handoff: "Finley" });
	// Talking about a handoff is not one.
	expect(splitHandoff("HANDOFF: Finley\nActually, one more thing from me.")).toEqual({
		reply: "HANDOFF: Finley\nActually, one more thing from me.",
	});
	expect(splitHandoff("We could do a handoff: later")).toEqual({ reply: "We could do a handoff: later" });
});

it("hands off to a member by name, never to itself or to someone outside the group", () => {
	expect(handoffTarget("finley", "nova-1", members)).toBe("finley-2");
	expect(handoffTarget("Nova", "nova-1", members)).toBeUndefined();
	expect(handoffTarget("Someone Else", "nova-1", members)).toBeUndefined();
});

it("asks those @mentioned, everyone for @everyone or @all, else the lead", () => {
	const pair = [
		{ id: "a", name: "Ada" },
		{ id: "b", name: "Bea" },
	];
	expect(addressees("@Bea can you?", pair, "a")).toEqual(["b"]);
	for (const all of ["@all look", "@ALL", "大家 @所有人 看看", "@everyone"])
		expect(addressees(all, pair, "a")).toEqual(["a", "b"]);
	expect(addressees("@allison hi", pair, "a")).toEqual(["a"]);
	expect(addressees("hello", pair, "a")).toEqual(["a"]);
});

it("asks the router for one member by its purpose, and takes only a member's name for an answer", async () => {
	const { routePrompt, routedMember } = await import("../src/groups/auto-answer.ts");
	const members = [
		{ id: "q", name: "Quill", purpose: "writes the newsletter" },
		{ id: "r", name: "Rover", purpose: "books travel" },
		{ id: "m", name: "Mo" },
	];
	const { system, user } = routePrompt(members, [{ author: "Rover", text: "Booked Tuesday." }], "and the return?");
	expect(system).toContain("- Rover: books travel");
	expect(system).toContain("- Mo\n");
	expect(system).toMatch(/^You are the router/);
	expect(user).toBe("Recent messages:\nRover: Booked Tuesday.\n\nThe owner's new message:\nand the return?");
	expect(routedMember("Rover", members)).toBe("r");
	expect(routedMember(" @rover. ", members)).toBe("r");
	expect(routedMember("Rover should take this.", members)).toBe("r");
	// No one, someone who is not a member, or more than one: the lead answers.
	expect(routedMember("LEAD", members)).toBeUndefined();
	expect(routedMember("Ada", members)).toBeUndefined();
	expect(routedMember("Rover or Quill", members)).toBeUndefined();
	// A name inside another word is not that member.
	expect(routedMember("Momentum", members)).toBeUndefined();
});
