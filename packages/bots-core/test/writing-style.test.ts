import { describe, expect, it } from "vitest";
import {
	learnWritingStyle,
	ownText,
	parseStyle,
	type SentEmail,
	sentEmailsFrom,
	type StyleNote,
	styleInput,
	WRITING_STYLE_LABEL,
} from "../src/memory/index.ts";

const NL = String.fromCharCode(10);
const lines = (...rows: string[]) => rows.join(NL);

describe("the owner's own words in a sent email", () => {
	it("drops quoted replies, forwards, signatures and quoted lines", () => {
		expect(ownText(lines("Sounds good, see you then.", "", "On Mon, 3 Nov 2026, Ana wrote:", "> Are we on?"))).toBe(
			"Sounds good, see you then.",
		);
		expect(ownText(lines("FYI below", "---------- Forwarded message ---------", "From: x"))).toBe("FYI below");
		expect(ownText(lines("Thanks!", "-- ", "Sam Smith", "CEO"))).toBe("Thanks!");
		expect(ownText(lines("Yes.", "> quoted", "Cheers"))).toBe(lines("Yes.", "Cheers"));
		expect(ownText(lines("Ok", "Sent from my phone"))).toBe("Ok");
	});
});

describe("what the model sees", () => {
	const email = (from: string, to: string[], text: string, automated?: boolean): SentEmail => ({
		from,
		to,
		text,
		...(automated ? { automated } : {}),
	});

	it("leaves out automated mail and mail with secrets, and labels the audience", () => {
		const input = styleInput([
			email("me@acme.com", ["bob@acme.com"], "Hi Bob, quick one."),
			email("me@acme.com", ["ana@other.org"], "Dear Ana, thank you."),
			email("me@gmail.com", ["ana@other.org"], "hey"),
			email("me@acme.com", ["noreply@shop.com"], "unsubscribe"),
			email("me@acme.com", ["bob@acme.com"], "digest", true),
			email("me@acme.com", ["bob@acme.com"], "the key is sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789"),
		]);
		expect(input).toEqual([
			{ audience: "same_organisation", text: "Hi Bob, quick one." },
			{ audience: "outside", text: "Dear Ana, thank you." },
			{ audience: "unknown", text: "hey" },
		]);
	});

	it("stays within the size bound", () => {
		const long = "x".repeat(3_000);
		expect(styleInput(Array.from({ length: 10 }, () => email("me@a.com", ["b@a.com"], long))).length).toBe(6);
	});
});

describe("the model's paragraph", () => {
	it("is kept only when it is style alone", () => {
		expect(parseStyle('{"style": "Short and warm; signs off with Cheers."}')).toBe(
			"Short and warm; signs off with Cheers.",
		);
		expect(parseStyle('Sure: {"style": null}')).toBeUndefined();
		expect(parseStyle('{"style": "Writes to bob@acme.com often."}')).toBeUndefined();
		expect(parseStyle('{"style": "Links https://example.com"}')).toBeUndefined();
		expect(parseStyle(`{"style": "${"a".repeat(600)}"}`)).toBeUndefined();
		expect(parseStyle("not json")).toBeUndefined();
	});
});

describe("learning the style", () => {
	const sent = [{ from: "me@acme.com", to: ["bob@acme.com"], text: "Hi Bob, all set. Cheers" }];
	const run = async (current: { description: string } | undefined, reply = '{"style": "Brief and friendly."}') => {
		const kept: StyleNote[] = [];
		const asked: string[] = [];
		const note = await learnWritingStyle({
			read: async () => sent,
			helper: async (_system, user) => {
				asked.push(user);
				return reply;
			},
			current: async () => current,
			keep: async (style) => {
				kept.push(style);
			},
		});
		return { note, kept, asked };
	};

	it("keeps the style as the shared note, labelled as learned from sent email", async () => {
		const { kept, asked } = await run(undefined);
		expect(kept).toEqual([
			{
				name: "writing-style",
				description: WRITING_STYLE_LABEL,
				body: "Writing style: Brief and friendly.",
				type: "preference",
			},
		]);
		expect(JSON.parse(asked[0]!)).toEqual({
			emails: [{ audience: "same_organisation", text: "Hi Bob, all set. Cheers" }],
		});
	});

	it("replaces its own earlier note, never one the owner wrote", async () => {
		expect((await run({ description: WRITING_STYLE_LABEL })).kept).toHaveLength(1);
		const owners = await run({ description: "How I like my emails" });
		expect(owners.kept).toEqual([]);
		expect(owners.asked).toEqual([]);
	});

	it("keeps nothing when the model has nothing to say or fails", async () => {
		expect((await run(undefined, '{"style": null}')).kept).toEqual([]);
		const failing = await learnWritingStyle({
			read: async () => {
				throw new Error("Gmail is down");
			},
			helper: async () => "",
			current: async () => undefined,
			keep: async () => {
				throw new Error("not reached");
			},
		});
		expect(failing).toBeUndefined();
	});
});

describe("a Gmail fetch result", () => {
	it("is read field by field into sent emails", () => {
		expect(
			sentEmailsFrom({
				messages: [
					{ sender: "me@acme.com", to: "bob@acme.com, ana@acme.com", messageText: "Hi", labelIds: ["SENT"] },
					{ sender: "me@acme.com", to: "news@x.com", preview: { body: "Weekly" }, labelIds: ["CATEGORY_UPDATES"] },
					{ sender: "me@acme.com", to: "x@y.com" },
					"junk",
				],
			}),
		).toEqual([
			{ from: "me@acme.com", to: ["bob@acme.com", "ana@acme.com"], text: "Hi", automated: false },
			{ from: "me@acme.com", to: ["news@x.com"], text: "Weekly", automated: true },
		]);
		expect(sentEmailsFrom({ data: { messages: [] } })).toEqual([]);
		expect(sentEmailsFrom(null)).toEqual([]);
	});
});
