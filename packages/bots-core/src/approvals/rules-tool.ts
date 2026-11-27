// The owner's rules from chat (spec section 13). The bot reads the owner's lasting rules ("always ask before emailing
// anyone outside my company") and proposes a change when the owner asks for one in chat; a change always shows the owner
// the rules before and after on a card, in every mode, and is written only once they allow it, and only if the rules
// did not change in between. Outside text can propose nothing the owner does not see whole.
import { defineTool, type ToolRegistration } from "@knightcode/durable";
import { lit, obj, opt, str, union } from "@knightcode/schema";
import { type Gate, gateResult } from "../actions/action-tools.ts";

/** The action a rule change is, as the gate and its adapter know it. */
export const RULES_ACTION = "approvals.rules";
export const RULES_MAX = 4000;

const text = (value: string, isError = false) => ({
	output: [{ type: "text" as const, text: value }],
	...(isError ? { isError } : {}),
});

/** my_rules: show the owner's rules, propose new ones for them to allow, or say what an action would meet. */
export function rulesTool(deps: {
	gate: Gate;
	read(): Promise<string>;
	/** What your approval settings would do with one of your tools (and its target) now, as a sentence; nothing runs. */
	check?(tool: string, target?: string): Promise<string>;
}): ToolRegistration {
	return defineTool({
		name: "my_rules",
		description:
			"The owner's lasting approval rules, in their own words, for every bot, chat and routine. show reads them. change proposes the whole new text (keep the rules they did not ask to change, word for word) when the owner asks you to add, change or remove a rule; they see it before and after and allow it. check says what the owner's approval settings would do now with one of your tools (tool: its name, such as send_email or an app tool; target: a recipient or repository): run, ask first and why, or be refused. check runs nothing.",
		deferred: true,
		parameters: obj({
			action: union([lit("show"), lit("change"), lit("check")]),
			rules: opt(str({ description: "For change: all the rules as they should read" })),
			tool: opt(str({ description: "For check: one of your tools by name" })),
			target: opt(str({ description: "For check: who or what it acts on (an email address, owner/repo)" })),
		}),
		execute: async (args) => {
			const before = (await deps.read()).trim();
			if (args.action === "show") return text(before ? `The owner's rules:\n${before}` : "The owner has no rules yet.");
			if (args.action === "check") {
				if (!deps.check) return text("Checking is not available here.", true);
				if (!args.tool?.trim()) return text("Say which of your tools to check.", true);
				return text(await deps.check(args.tool.trim(), args.target?.trim() || undefined));
			}
			const after = (args.rules ?? "").trim();
			if (after.length > RULES_MAX) return text(`Rules are at most ${RULES_MAX} characters.`, true);
			if (after === before) return text("Those are the rules already; nothing to change.");
			return gateResult(
				await deps.gate(
					{
						tool: RULES_ACTION,
						title: after ? "Change your approval rules" : "Remove your approval rules",
						target: "rules",
						args: { before, rules: after },
						change: { before: before || "(no rules)", after: after || "(no rules)" },
					},
					{ alwaysAsk: true },
				),
			);
		},
	}) as ToolRegistration;
}
