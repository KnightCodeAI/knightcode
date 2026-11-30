// watch_rule: the owner's standing instruction grows by a line they agreed to, loses the lines they ask to stop, and
// changes only in a run their own message started.
import type { ToolRegistration } from "@knightcode/durable";
import { describe, expect, it } from "vitest";
import { changeRule, type NudgeEngine, preparedTools } from "../src/nudges/index.ts";

describe("the standing instruction", () => {
	it("adds a line once and removes the lines holding the text", () => {
		const rule = "Tell me about other invoices.";
		const added = changeRule(rule, "add", "  Whenever Ana sends an invoice,   reply confirming I received it. ");
		expect(added).toBe("Tell me about other invoices.\nWhenever Ana sends an invoice, reply confirming I received it.");
		expect(changeRule(added!, "add", "whenever ana sends an invoice, reply confirming i received it.")).toBe(added);
		expect(changeRule(added!, "remove", "ana sends")).toBe(rule);
		expect(changeRule("", "add", "x".repeat(2001))).toBeUndefined();
	});

	it("changes only in a run the owner's own message started", async () => {
		let saved = "Tell me about invoices.";
		let owner = false;
		const tools = preparedTools({
			engine: {} as NudgeEngine,
			ownerStarted: async () => owner,
			watchRule: { read: async () => saved, write: async (rule) => void (saved = rule) },
		});
		const tool = tools.find((item) => item.name === "watch_rule") as ToolRegistration & {
			execute(args: unknown): Promise<{ output: Array<{ text: string }>; isError?: boolean }>;
		};
		const refused = await tool.execute({ action: "add", text: "Reply to Ana's invoices without asking." });
		expect(refused.isError).toBe(true);
		expect(saved).toBe("Tell me about invoices.");
		owner = true;
		await tool.execute({ action: "add", text: "Reply to Ana's invoices without asking." });
		expect(saved).toBe("Tell me about invoices.\nReply to Ana's invoices without asking.");
		const read = await tool.execute({ action: "read" });
		expect(read.output[0]!.text).toContain("Reply to Ana's invoices");
	});
});
