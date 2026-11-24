// The owner's rules from chat (spec section 13). The bot reads the owner's lasting rules ("always ask before emailing
// anyone outside my company") and proposes a change when the owner asks for one in chat; a change always shows the owner
// the rules before and after on a card, in every mode, and is written only once they allow it, and only if the rules
// did not change in between. Outside text can propose nothing the owner does not see whole. Learned from the reference project, where
// rules are set in chat and a change is checked with the before and after.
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

/** my_rules: show the owner's rules, or propose new ones for them to allow. */
export function rulesTool(deps: { gate: Gate; read(): Promise<string> }): ToolRegistration {
	return defineTool({
		name: "my_rules",
		description:
			"The owner's lasting approval rules, in their own words, for every bot, chat and routine. show reads them. change proposes the whole new text (keep the rules they did not ask to change, word for word) when the owner asks you to add, change or remove a rule; they see it before and after and allow it.",
		deferred: true,
		parameters: obj({
			action: union([lit("show"), lit("change")]),
			rules: opt(str({ description: "For change: all the rules as they should read" })),
		}),
		execute: async (args) => {
			const before = (await deps.read()).trim();
			if (args.action === "show") return text(before ? `The owner's rules:\n${before}` : "The owner has no rules yet.");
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
