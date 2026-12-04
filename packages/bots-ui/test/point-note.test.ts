import { describe, expect, it } from "vitest";
import { elementNoteMessage } from "../src/computer/PointNote.tsx";

describe("a note about something on the bot's screen", () => {
	it("gives the owner's words, then the element as the bot finds it again", () => {
		expect(
			elementNoteMessage(
				{ ref: "412", role: "button", name: "Pay now", selector: "#pay", text: "Pay now" },
				"https://shop.example/checkout",
				"  Don't press this one yet. ",
			),
		).toBe(
			"Don't press this one yet.\n\n(About the button “Pay now” I pointed at on your screen: ref 412, selector #pay, on https://shop.example/checkout.)",
		);
		expect(elementNoteMessage({ ref: "9", role: "img", name: "" }, undefined, "What is this?")).toBe(
			"What is this?\n\n(About the img I pointed at on your screen: ref 9.)",
		);
	});
});
