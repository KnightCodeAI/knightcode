// Billing on Node (node-runtime.md section 11.12), against a real Postgres (skipped without BOTS_TEST_DATABASE_URL) and
// the Stripe emulator: Stripe's webhook (a forged signature, a replay), top-ups with their receipt and refunds, the
// trial's limits, the plan's dates, a lapsed plan stopping routines, usage per bot, routine and model (and a real run's
// usage on the usage page), and refunds and old events applied once. From the Worker's billing.test.ts (its first
// seven cases; the last two are the Stripe provider's, in bots-adapters); the user object's calls became bots-core's
// billing in the account's scope, the webhook route and the billing routes.
import { applyBilling, balance, billingChanges, billingView, computerHoursCredits, PLAN, plan, recordUsage, reserveFor, type StripeEvent, usageSummary } from "@knightcode/bots-core/billing";
import { hmacHex } from "@knightcode/bots-core/channels";
import { linkBank } from "@knightcode/bots-core/payments";
import { PlaidClient } from "@knightcode/bots-adapters/providers/finance/plaid";
import { StripeBilling, TopUpTooSmall } from "@knightcode/bots-adapters/providers/payment-wallet/stripe";
import { scopedDatabase } from "@knightcode/bots-db";
import { testServerUrl } from "@knightcode/bots-db/testing";
import type { Billing, UsageRow } from "@knightcode/bots-protocol";
import type { Sql } from "@knightcode/bots-ports";
import { createEmulator, type Emulator } from "emulate";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accountWithBot, type ApiHarness, openApiHarness, socketTicket, uiSocket } from "./support/api-harness.ts";
import { PLAID_TEST, startPlaid } from "./support/plaid-emulator.ts";

const SECRET = "test-stripe-webhook-secret";
const STRIPE_KEY = "sk_test_knightcode_bots";

describe.skipIf(!testServerUrl)("billing", () => {
	let harness: ApiHarness;
	let front = "";
	let pool: pg.Pool;
	let stripe: Emulator;
	let plaid: Awaited<ReturnType<typeof startPlaid>>;
	let kek: CryptoKey;
	let topUpProduct = "";

	beforeAll(async () => {
		harness = await openApiHarness();
		stripe = await createEmulator({ service: "stripe", port: 0, seed: { stripe: {} } } as never);
		plaid = await startPlaid();
		topUpProduct = ((await (await stripeCall("/v1/products", { name: "KnightCode Bots credits" })).json()) as { id: string }).id;
		const started = await harness.start({
			idleMs: 30_000,
			payments: { stripe: { secretKey: STRIPE_KEY, apiUrl: stripe.url, webhookSecret: SECRET, topUpProduct }, bank: new PlaidClient({ ...PLAID_TEST, apiUrl: plaid.url }) },
		});
		front = started.base;
		kek = started.composition.kek;
		pool = new pg.Pool({ connectionString: harness.database.runtimeUrl, max: 4 });
	}, 180_000);

	afterAll(async () => {
		await pool?.end();
		await plaid?.close();
		await stripe?.close();
		await harness?.close();
	});

	function stripeCall(path: string, form: Record<string, string>) {
		return fetch(`${stripe.url}${path}`, { method: "POST", headers: { authorization: `Bearer ${STRIPE_KEY}`, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form) });
	}
	const inAccount = <T>(accountId: string, work: (sql: Sql) => Promise<T>) => scopedDatabase(pool).account(accountId, work);
	const event = (type: string, object: Record<string, unknown>, created?: number): StripeEvent => ({
		id: `evt_${crypto.randomUUID()}`,
		type,
		...(created !== undefined ? { created } : {}),
		data: { object: { id: "obj", ...object } as never },
	});
	/** Posts `body` to the Stripe webhook as Stripe would sign it. */
	const deliver = async (body: StripeEvent, secret = SECRET) => {
		const raw = JSON.stringify(body);
		const t = Math.floor(Date.now() / 1000);
		return fetch(`${front}/hooks/stripe`, { method: "POST", headers: { "stripe-signature": `t=${t},v1=${await hmacHex(secret, `${t}.${raw}`)}`, "content-type": "application/json" }, body: raw });
	};
	const apply = async (accountId: string, stripeEvent: StripeEvent) =>
		inAccount(accountId, async (sql) => applyBilling(sql, accountId, (await billingChanges(stripeEvent, { fee: async () => 0 }))!.changes));
	const credits = async (accountId: string) => (await inAccount(accountId, (sql) => balance(sql, accountId))).credits;

	it("a replayed invoice.paid credits once, and a forged signature changes nothing", async () => {
		const { accountId: account } = await accountWithBot(front, "Payer");
		const paid = event("invoice.paid", { id: "in_1", amount_paid: 1000, parent: { subscription_details: { metadata: { account } } } });
		expect((await deliver(paid, "wrong-secret")).status).toBe(401);
		expect(await credits(account)).toBe(0);
		for (let i = 0; i < 3; i++) expect((await deliver(paid)).status).toBe(200);
		expect(await credits(account)).toBe(computerHoursCredits(PLAN.includedComputerHours));
		expect(await inAccount(account, (sql) => plan(sql, account))).toBe("active");
		// The journal recorded the grant once.
		expect((await harness.database.query("SELECT 1 FROM billing_journal WHERE account_id = $1 AND kind = 'grant'", [account])).rowCount).toBe(1);
	}, 60_000);

	it("a $5 top-up with a $0.45 fee credits once with one receipt, a refund comes off once, and a $4 top-up is refused", async () => {
		const { client, accountId: account } = await accountWithBot(front, "Topper");
		const completed = event("checkout.session.completed", { metadata: { account, kind: "topup" }, payment_status: "paid", amount_total: 500, payment_intent: "pi_5" });
		const changes = await billingChanges(completed, { fee: async (intent) => (intent === "pi_5" ? 45 : 0) });
		await inAccount(account, (sql) => applyBilling(sql, account, changes!.changes));
		await inAccount(account, (sql) => applyBilling(sql, account, changes!.changes));
		expect(await credits(account)).toBe(413);
		// One receipt, though the event came twice; the billing screen shows it.
		const billing = (await (await client.get("/api/billing")).json()) as Billing;
		expect(billing.receipts).toEqual([{ id: "topup:pi_5", at: expect.any(Number), amount: 5, fee: 0.45, credited: 4.13 }]);
		expect(billing.credits).toBe(4.13);
		// A refund comes off once.
		await apply(account, event("charge.refunded", { id: "ch_5", amount_refunded: 500, metadata: { account } }));
		await apply(account, event("charge.refunded", { id: "ch_5", amount_refunded: 500, metadata: { account } }));
		expect(await credits(account)).toBe(413 - Math.floor(500 / 1.1));
		// Checkout against the Stripe emulator; the route refuses less than $5 as the protocol does.
		const billingApi = new StripeBilling({ secretKey: STRIPE_KEY, apiUrl: stripe.url, topUpProduct });
		await expect(billingApi.checkoutTopUp({ accountId: account, amountCents: 400, returnUrl: "https://bots.knightcode.dev/billing" })).rejects.toThrow(TopUpTooSmall);
		expect((await billingApi.checkoutTopUp({ accountId: account, amountCents: 500, returnUrl: "https://bots.knightcode.dev/billing" })).url).toMatch(/^https?:\/\//);
		expect(((await (await client.post("/api/billing/top-up", { amount: 15 })).json()) as { url: string }).url).toMatch(/^https?:\/\//);
		expect((await client.post("/api/billing/top-up", { amount: 4 })).status).toBe(400);
	}, 60_000);

	it("bank links and Composio overage are unavailable during the trial", async () => {
		const { accountId: account } = await accountWithBot(front, "Trialist");
		const trial = event("customer.subscription.created", { id: "sub_t", status: "trialing", metadata: { account } });
		await apply(account, trial);
		await apply(account, trial);
		expect(await inAccount(account, (sql) => plan(sql, account))).toBe("trialing");
		expect(await credits(account)).toBe(computerHoursCredits(PLAN.trialComputerHours));
		expect(await inAccount(account, (sql) => reserveFor(sql, account, "bank", 1))).toBe("insufficient");
		expect(await inAccount(account, (sql) => reserveFor(sql, account, "composio", 1))).toBe("insufficient");
		const finance = { database: scopedDatabase(pool), kek, bank: new PlaidClient({ ...PLAID_TEST, apiUrl: plaid.url }) };
		expect(await linkBank(finance, account, "public-trial")).toBe("insufficient");
		// The trial's computer time works.
		expect(await inAccount(account, (sql) => reserveFor(sql, account, "computer", 1))).toMatchObject({ kind: "computer" });
	}, 60_000);

	it("the plan shows the subscription's trial end and renewal, and an ending plan no renewal", async () => {
		const { client, accountId: account } = await accountWithBot(front, "Dated");
		const view = async () => (await (await client.get("/api/billing")).json()) as Billing;
		await apply(account, event("customer.subscription.created", { id: "sub_d", status: "trialing", trial_end: 1_800_000_000, items: { data: [{ current_period_end: 1_800_000_000 }] }, metadata: { account } }, 1));
		expect(await view()).toMatchObject({ plan: "trial", trialEndsAt: 1_800_000_000_000, renewsAt: 1_800_000_000_000 });
		await apply(account, event("customer.subscription.updated", { id: "sub_d", status: "active", items: { data: [{ current_period_end: 1_802_000_000 }] }, metadata: { account } }, 2));
		const active = await view();
		expect(active).toMatchObject({ plan: "active", renewsAt: 1_802_000_000_000 });
		expect(active.trialEndsAt).toBeUndefined();
		await apply(account, event("customer.subscription.updated", { id: "sub_d", status: "active", cancel_at_period_end: true, items: { data: [{ current_period_end: 1_802_000_000 }] }, metadata: { account } }, 3));
		const ending = await view();
		expect(ending.renewsAt).toBeUndefined();
		expect(ending.endsAt).toBe(1_802_000_000_000);
	}, 60_000);

	it("a failed renewal stops routines and the computer, while sign-in and history still work", async () => {
		const { client, accountId: account, bot } = await accountWithBot(front, "Lapser");
		await inAccount(account, (sql) => applyBilling(sql, account, [{ type: "grant", cents: 1000, key: "seed-lapse" }, { type: "plan", status: "active", at: Date.now() }]));
		const routine = (await (await client.post("/api/routines", { botId: bot.id, active: true, name: "Daily", prompt: "Say hi", triggers: [{ kind: "schedule", cron: "0 9 * * *", timeZone: "UTC" }], grant: { actions: [], targets: [], limits: {} } })).json()) as { id: string };
		await apply(account, event("invoice.payment_failed", { id: "in_f", parent: { subscription_details: { metadata: { account } } } }));
		expect(await inAccount(account, (sql) => plan(sql, account))).toBe("lapsed");
		expect(await inAccount(account, (sql) => reserveFor(sql, account, "computer", 1))).toBe("insufficient");
		const tried = await client.post(`/api/routines/${routine.id}/test`, {});
		expect(tried.status).toBe(402);
		expect((await harness.database.query("SELECT 1 FROM routine_runs WHERE routine_id = $1", [routine.id])).rowCount).toBe(0);
		// Signing in and reading the bots and their history still work.
		expect((await client.post("/api/bots/query", {})).status).toBe(200);
		expect((await client.post(`/api/bots/${bot.id}/history`, {})).status).toBe(200);
	}, 60_000);

	it("records usage per bot, routine and model, and a real run's on the usage page", async () => {
		const { client, accountId: account, bot } = await accountWithBot(front, "Counter");
		await inAccount(account, async (sql) => {
			await recordUsage(sql, account, [
				{ botId: "b1", routineId: "r1", model: "fake/fake-model", input: 50, output: 10, cost: 0.005 },
				{ botId: "b1", routineId: "r1", model: "fake/fake-fast", input: 5, output: 1, cost: 0 },
			]);
			await recordUsage(sql, account, [{ botId: "b2", model: "fake/fake-model", input: 1, output: 1, cost: 0 }]);
		});
		const usage = await inAccount(account, (sql) => usageSummary(sql));
		expect(usage.byBot.map((row) => [row.key, row.runs])).toEqual([
			["b1", 2],
			["b2", 1],
		]);
		expect(usage.byRoutine.map((row) => row.key)).toEqual(["r1"]);
		expect(usage.byModel.find((row) => row.key === "fake/fake-model")).toMatchObject({ input: 51, output: 11 });
		// A run through the socket: the provider's usage report lands on the usage page under the bot and its model.
		const socket = await uiSocket(front, await socketTicket(client));
		socket.send({ type: "subscribe", botId: bot.id });
		await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
		socket.send({ type: "submit", botId: bot.id, text: "hello", requestId: "r-usage" });
		const rows = async () => ((await (await client.post("/api/usage", {})).json()) as { rows: UsageRow[] }).rows.filter((row) => row.botId === bot.id);
		await expect.poll(rows, { timeout: 30_000 }).toEqual([expect.objectContaining({ botId: bot.id, model: { provider: "fake", modelId: "fake-model" }, runs: 1, inputTokens: expect.any(Number) })]);
		expect((await rows())[0]!.inputTokens).toBeGreaterThan(0);
		socket.ws.close();
	}, 60_000);

	it("cumulative refunds come off once each, and an old event never overrides a newer plan state", async () => {
		const { accountId: account } = await accountWithBot(front, "Reviewer");
		await inAccount(account, (sql) => applyBilling(sql, account, [{ type: "grant", cents: 1_000, key: "seed-r12" }]));
		const refunded = (total: number) => event("charge.refunded", { id: "ch_r", amount_refunded: total, metadata: { account } });
		// 100 refunded, then 200 cumulatively: 181 comes off in all, not 90 + 181.
		await apply(account, refunded(100));
		await apply(account, refunded(200));
		await apply(account, refunded(200));
		expect(await credits(account)).toBe(1_000 - Math.floor(200 / 1.1));
		const at = (seconds: number, type: string, object: Record<string, unknown>) => event(type, { ...object, metadata: { account } }, seconds);
		await apply(account, at(100, "invoice.paid", { id: "in_old", amount_paid: 1000 }));
		await apply(account, at(200, "customer.subscription.deleted", { id: "sub_1" }));
		expect(await inAccount(account, (sql) => plan(sql, account))).toBe("lapsed");
		// Stripe redelivers the old invoice.paid: its credit was already given, and it does not reactivate the plan.
		await apply(account, at(100, "invoice.paid", { id: "in_old", amount_paid: 1000 }));
		expect(await inAccount(account, (sql) => plan(sql, account))).toBe("lapsed");
		// The billing screen shows the lapsed plan.
		expect((await inAccount(account, (sql) => billingView(sql, account))).plan).toBe("lapsed");
	}, 60_000);
});
