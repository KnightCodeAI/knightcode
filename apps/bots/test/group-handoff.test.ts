// A group member hands the next step to another by ending its message with "HANDOFF: <name>".
import { expect, it } from "vitest";
import { handoffTarget, splitHandoff } from "../src/team/groups.ts";

const members = [
	{ id: "nova-1", name: "Nova" },
	{ id: "finley-2", name: "Finley" },
];

it("reads a handoff only from the reply's last line", () => {
	expect(splitHandoff("Draft is ready.\nHANDOFF: Finley")).toEqual({ reply: "Draft is ready.", handoff: "Finley" });
	expect(splitHandoff("Draft is ready.\n\nhandoff: @finley.")).toEqual({ reply: "Draft is ready.", handoff: "finley" });
	expect(splitHandoff("HANDOFF: Finley")).toEqual({ reply: "", handoff: "Finley" });
	// Talking about a handoff is not one.
	expect(splitHandoff("HANDOFF: Finley\nActually, one more thing from me.")).toEqual({ reply: "HANDOFF: Finley\nActually, one more thing from me." });
	expect(splitHandoff("We could do a handoff: later")).toEqual({ reply: "We could do a handoff: later" });
});

it("hands off to a member by name, never to itself or to someone outside the group", () => {
	expect(handoffTarget("finley", "nova-1", members)).toBe("finley-2");
	expect(handoffTarget("Nova", "nova-1", members)).toBeUndefined();
	expect(handoffTarget("Someone Else", "nova-1", members)).toBeUndefined();
});
