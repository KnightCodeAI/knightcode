import { describe, expect, it } from "vitest";
import { openItems } from "../src/onboarding/Checklist.tsx";
import { previewAction } from "../src/settings/Approvals.tsx";
import { onePasswordRow } from "../src/settings/OnePassword.tsx";
import { validTopUp } from "../src/settings/Billing.tsx";
import { anchorOf } from "../src/settings/parts.tsx";
import { deviceHint } from "../src/settings/Devices.tsx";

describe("settings", () => {
	const rules = {
		allow: [{ id: "a", kind: "tool" as const, value: "github.comment" }],
		block: [{ id: "b", kind: "site" as const, value: "https://bank.example.com" }],
	};
	it("previews what happens to an action in each mode", () => {
		expect(previewAction({ mode: "never", ...rules }, "https://bank.example.com/pay")).toMatch(/^Refused/);
		expect(previewAction({ mode: "ask", ...rules }, "github.comment")).toMatch(
			/without asking: it is on the Always allow/,
		);
		expect(previewAction({ mode: "ask", ...rules }, "email.send")).toMatch(/^Asks first/);
		expect(previewAction({ mode: "auto", ...rules }, "email.send")).toMatch(/reviewer/);
		expect(previewAction({ mode: "ask", ...rules }, "  ")).toBe("");
	});
	it("offers 1Password's Connect only when it can work, and otherwise says what to use instead", () => {
		expect(onePasswordRow({ connected: false, available: false })).toMatchObject({
			title: "Not available yet",
			connect: false,
		});
		expect(onePasswordRow({ connected: false, available: false }).hint).toMatch(/website login/);
		expect(onePasswordRow({ connected: false })).toMatchObject({ title: "Not connected", connect: true });
		expect(onePasswordRow({ connected: true, account: "a@example.com" })).toMatchObject({
			title: "Connected · a@example.com",
			connect: false,
		});
		// Still loading: no button yet.
		expect(onePasswordRow(undefined).connect).toBe(false);
	});
	it("says which signed-in device is this one, and when each other one was last used", () => {
		const now = Date.parse("2026-12-01T12:00:00Z");
		const device = {
			id: "d",
			name: "Safari on iOS",
			signedInAt: now - 3 * 86_400_000,
			lastSeenAt: now - 3 * 3_600_000,
			current: false,
		};
		expect(deviceHint(device, now)).toMatch(/^Last used 3h ago · signed in /);
		expect(deviceHint({ ...device, lastSeenAt: now }, now)).toMatch(/^Last used just now · /);
		expect(deviceHint({ ...device, current: true }, now)).toMatch(/^This device · signed in /);
	});
	it("refuses top-ups under $5", () => {
		expect(validTopUp(4)).toBe(false);
		expect(validTopUp(4.99)).toBe(false);
		expect(validTopUp(5)).toBe(true);
		expect(validTopUp(Number.NaN)).toBe(false);
	});
	it("makes anchors and lists open onboarding steps", () => {
		expect(anchorOf("Model for new bots")).toBe("model-for-new-bots");
		expect(
			openItems([
				{ id: "bot", done: true },
				{ id: "app", done: false },
			]).map((i) => i.id),
		).toEqual(["app"]);
	});
});

describe("approval lists", () => {
	it("previews Always ask over Always allow, and names narrowed allows for a bare tool", async () => {
		const { previewAction, ruleHint } = await import("../src/settings/Approvals.tsx");
		const settings = {
			mode: "ask" as const,
			allow: [
				{ id: "a", kind: "tool" as const, value: "github.comment" },
				{ id: "n", kind: "tool" as const, value: "email.send", target: "dana@example.com", botId: "b1" },
			],
			ask: [{ id: "q", kind: "tool" as const, value: "github.comment" }],
			block: [],
		};
		expect(previewAction(settings, "github.comment")).toMatch(/^Asks first: it is on the Always ask list/);
		expect(previewAction(settings, "email.send")).toBe(
			"Asks first, since it changes something. Always allow covers it for dana@example.com.",
		);
		expect(ruleHint(settings.allow[1]!, (id) => (id === "b1" ? "Echo" : "?"))).toBe("Tool · Echo only");
		expect(ruleHint(settings.allow[0]!, () => "?")).toBe("Tool · every bot");
	});
});
