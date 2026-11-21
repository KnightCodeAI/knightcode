// An app event as the bot reads it: readable fields, no encoded parts, HTML as its text. From
// apps/bots/test/app-triggers.test.ts, the two pure cases, unchanged.
import { expect, it } from "vitest";
import { readableEvent } from "../src/routines/index.ts";

it("shows an app event as readable fields, without the message's encoded parts", () => {
	const gmail = {
		message_id: "19a1",
		message_text: "Please book a table for four on Saturday at 8pm.",
		sender: "Raghav <owner@example.com>",
		subject: "T-Gmail trigger check",
		labelIds: ["UNREAD", "INBOX"],
		preview: { subject: "T-Gmail trigger check", body: "Please book a table" },
		payload: {
			parts: [
				{
					body: {
						data: "PGRpdiBkaXI9Imx0ciI-UGxlYXNlIGJvb2sgYSB0YWJsZSBmb3IgZm91ciBvbiBTYXR1cmRheSBhdCA4cG0uPC9kaXY-PGRpdiBkaXI9Imx0ciI-UGxlYXNl",
					},
				},
			],
		},
		attachment:
			"PGRpdiBkaXI9Imx0ciI-UGxlYXNlIGJvb2sgYSB0YWJsZSBmb3IgZm91ciBvbiBTYXR1cmRheSBhdCA4cG0uPC9kaXY-PGRpdiBkaXI9Imx0ciI-UGxlYXNl",
	};
	const text = readableEvent(gmail);
	expect(text).toContain("sender: Raghav <owner@example.com>");
	expect(text).toContain("message_text: Please book a table for four on Saturday at 8pm.");
	expect(text).toContain("labelIds: UNREAD, INBOX");
	expect(text).toContain("preview.subject: T-Gmail trigger check");
	expect(text).not.toContain("PGRpdiBk");
	expect(text).not.toContain("parts");
});

it("reads an HTML-only mail as its text", () => {
	const html = `<html><head><style>td{color:red}</style></head><body><table><tr><td valign="top">Dear Customer,</td></tr><tr><td>Rs.300.00 is debited &amp; credited.</td></tr></table></body></html>`;
	const text = readableEvent({ message_text: html, subject: "Use <b> for bold" });
	expect(text).toContain("message_text: Dear Customer,\nRs.300.00 is debited & credited.");
	expect(text).not.toMatch(/<td|valign|color:red/);
	// Text that only mentions a tag is left as it is.
	expect(text).toContain("subject: Use <b> for bold");
});
