import { describe, expect, test } from "vitest";
import { browserOutput, outputText, signInNote } from "../src/computers/browser-tools.ts";

const news = {
	id: "v1",
	name: "News",
	kind: "login",
	origin: "https://news.example",
	fields: ["username", "password"],
};

describe("a page that asks to sign in", () => {
	test("with no saved login for the site, the bot hands the owner the screen", () => {
		const note = signInNote("password", "https://www.mail.example/login", [news]);
		expect(note).toContain("the vault has no login for mail.example");
		expect(note).toContain('request_takeover with the reason "Sign in to mail.example"');
		expect(note).toContain("Never ask for a password in chat");
	});

	test("with a saved login for the site, the bot fills it; a login for another site does not count", () => {
		const note = signInNote("password", "https://news.example/login", [
			news,
			{ ...news, id: "v2", name: "Mail", origin: "https://mail.example" },
		]);
		expect(note).toBe(
			'This page asks to sign in. The vault has a login for news.example: "News" (vault item v1, fields username, password). Fill the fields with browser_act (vaultItem and field); you never see the values.',
		);
		// Another scheme or port is another site.
		expect(signInNote("password", "http://news.example/login", [news])).toContain("no login for news.example");
	});

	test("a code box is filled from a saved authenticator, else the owner gives the code", () => {
		const withKey = { ...news, fields: ["username", "password", "one-time code"] };
		expect(signInNote("code", "https://news.example/verify", [withKey])).toContain(
			"holds the site's authenticator: fill its one-time code field",
		);
		const asked = signInNote("code", "https://news.example/verify", [news]);
		expect(asked).toContain('request_secret with kind "code"');
		expect(asked).toContain('request_takeover with the reason "Enter the code for news.example"');
	});

	test("the bot reads the note before the page", () => {
		const text = outputText(
			browserOutput({ url: "https://mail.example/login", signInNote: "SIGN-IN NOTE", snapshot: "Page text: Sign in" }),
		);
		expect(text.indexOf("SIGN-IN NOTE")).toBeGreaterThan(-1);
		expect(text.indexOf("SIGN-IN NOTE")).toBeLessThan(text.indexOf("Page text"));
	});
});
