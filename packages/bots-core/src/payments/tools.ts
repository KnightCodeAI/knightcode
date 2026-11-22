// The bot's payment and bank tools (spec section 22): buy asks to buy something, refused above the bot's limits with no
// card and no approval, else a spending card the owner confirms with their passkey; bank_accounts lists the owner's
// linked accounts, read-only. Offered only where payments and bank data are. Copied from the Worker's BotObject
// (#paymentTools' buy, #financeTools); fill_card, which types the card into the checkout page on the bot's computer,
// arrives with the computers topic.
import { defineTool, type ToolRegistration } from "@knightcode/durable";
import { bool, num, obj, opt, str } from "@knightcode/schema";
import { type Gate, gateMessage } from "../actions/action-tools.ts";
import type { BankAccount } from "./finance.ts";

const text = (value: string, isError = false) => ({
	output: [{ type: "text" as const, text: value }],
	...(isError ? { isError } : {}),
});

/** buy: the bot's limits first, then an approval that always asks, with the purchase on its card. */
export function buyTool(deps: {
	/** The bot's limits for `amount` cents. */
	spendCheck(amount: number): Promise<{ ok: true } | { ok: false; reason: string }>;
	gate: Gate;
}): ToolRegistration {
	return defineTool({
		name: "buy",
		description:
			"Ask to buy something: merchant, amount in cents, currency and item. The owner confirms with their passkey.",
		deferred: true,
		parameters: obj({ merchant: str(), amount: num(), currency: str(), item: str(), acceptsSharedTokens: opt(bool()) }),
		execute: async (args) => {
			const purchase = {
				merchant: args.merchant,
				amount: Math.round(args.amount),
				currency: args.currency.toUpperCase(),
				item: args.item,
			};
			// Above the bot's limits: refused here, with no card and no approval.
			const limits = await deps.spendCheck(purchase.amount);
			if (!limits.ok) return text(`Not bought: ${limits.reason}`, true);
			const result = await deps.gate(
				{
					tool: "payments.purchase",
					title: `Buy ${purchase.item} from ${purchase.merchant}`,
					target: purchase.merchant,
					// A fresh nonce makes every purchase's digest, and so its passkey challenge, its own: one assertion confirms one approval.
					args: { ...purchase, acceptsSharedTokens: args.acceptsSharedTokens ?? false, nonce: crypto.randomUUID() },
					spend: {
						merchant: purchase.merchant,
						amount: purchase.amount / 100,
						currency: purchase.currency,
						item: purchase.item,
					},
				},
				{ alwaysAsk: true },
			);
			if (result.decision === "ask")
				return text(
					`Waiting for the owner to confirm with their passkey (approval ${result.approvalId}). Then use fill_card or the shared token.`,
				);
			return text(gateMessage(result).text, true);
		},
	}) as ToolRegistration;
}

/** bank_accounts: the owner's linked accounts with balances, read-only. */
export function bankAccountsTool(accounts: () => Promise<BankAccount[]>): ToolRegistration {
	return defineTool({
		name: "bank_accounts",
		description: "List the owner's linked bank, card, loan and brokerage accounts with balances (read-only).",
		deferred: true,
		parameters: obj({}),
		execute: async () => text(JSON.stringify(await accounts())),
	}) as ToolRegistration;
}
