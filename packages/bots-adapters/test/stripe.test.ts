// The payment-wallet/stripe provider's calls: cancelling ends each live subscription at its period end, and a fee
// Stripe reports in the settlement currency comes back in the payment's cents. From the Worker's billing.test.ts (its
// last two cases), unchanged apart from the imports.
import { expect, it, vi } from "vitest";
import { StripeBilling } from "../src/providers/payment-wallet/stripe/index.ts";

it("cancelling the plan tells Stripe to end each live subscription at its period end", async () => {
	const calls: string[] = [];
	const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const url = String(input);
		calls.push(
			`${init?.method ?? "GET"} ${url.replace("https://stripe.test", "")} ${init?.body ? String(init.body) : ""}`.trim(),
		);
		const data = [
			{ id: "sub_trial", status: "trialing" },
			{ id: "sub_old", status: "canceled" },
		];
		return Response.json(url.includes("?customer=") ? { data } : {});
	});
	try {
		await new StripeBilling({ secretKey: "sk_test_x", apiUrl: "https://stripe.test" }).cancelAtPeriodEnd("cus_1");
	} finally {
		spy.mockRestore();
	}
	expect(calls).toEqual([
		"GET /v1/subscriptions?customer=cus_1&status=all&limit=100",
		"POST /v1/subscriptions/sub_trial cancel_at_period_end=true",
	]);
});

it("a fee Stripe reports in the settlement currency comes back in the payment's cents", async () => {
	const spy = vi
		.spyOn(globalThis, "fetch")
		.mockImplementation(async () =>
			Response.json({ latest_charge: { balance_transaction: { fee: 200, currency: "aed", exchange_rate: 3.67255 } } }),
		);
	try {
		expect(await new StripeBilling({ secretKey: "sk_test_x", apiUrl: "https://stripe.test" }).fee("pi_aed")).toBe(54);
	} finally {
		spy.mockRestore();
	}
});
