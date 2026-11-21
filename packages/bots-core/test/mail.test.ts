// The mail topic's pure parts, from apps/bots/test/channels.test.ts: what a mail says, read as text, and the
// address rules (the database half of the address case is in apps/bots-api/test/channels.test.ts).
import { expect, it } from "vitest";
import { botAddress, mailText, refusal, threadHeaders } from "../src/mail/index.ts";

it("reads a mail's own words: no headers, the plain part of multipart mail, transfer encodings undone", () => {
	expect(mailText("From: a@b.c\r\nSubject: Hi\r\n\r\nWhat is 7 times 6?\r\n")).toBe("What is 7 times 6?");
	expect(mailText("From: a@b.c\nSubject: Hi\n\nLF only\n")).toBe("LF only");
	const multipart = [
		'Content-Type: multipart/alternative; boundary="b1"',
		"",
		"--b1",
		"Content-Type: text/plain; charset=utf-8",
		"Content-Transfer-Encoding: quoted-printable",
		"",
		"Caf=C3=A9 at 9? A long line that was =",
		"wrapped.",
		"--b1",
		"Content-Type: text/html; charset=utf-8",
		"",
		"<p>Café at 9?</p>",
		"--b1--",
	].join("\r\n");
	expect(mailText(multipart)).toBe("Café at 9? A long line that was wrapped.");
	const html = [
		"Content-Type: text/html",
		"Content-Transfer-Encoding: base64",
		"",
		btoa("<p>Hello <b>there</b></p>"),
	].join("\n");
	expect(mailText(html)).toBe("Hello there");
});

it("makes a bot's address from its name and refuses reserved words and lookalikes", () => {
	expect(botAddress("Reviewer", "Raghav", "bots.knightcode.dev")).toBe("reviewer.raghav@bots.knightcode.dev");
	expect(botAddress("Reviewer", "Raghav", "mail.example")).toBe("reviewer.raghav@mail.example");
	expect(refusal("admin.raghav")).toMatch(/reserved/);
	expect(refusal("knightc0de-help.raghav")).toMatch(/brand/);
	expect(refusal("reviewer.raghav")).toBeUndefined();
});

it("threads a reply: In-Reply-To the message, References its chain plus it", () => {
	expect(threadHeaders("<m2@x>", ["<m1@x>"])).toEqual({ "In-Reply-To": "<m2@x>", References: "<m1@x> <m2@x>" });
	expect(threadHeaders(undefined)).toEqual({});
});
