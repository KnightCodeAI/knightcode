// Payments and bank data on Node (node-runtime.md section 11.12), against a real Postgres (skipped without
// BOTS_TEST_DATABASE_URL), the Stripe emulator and the Plaid emulator: a purchase's passkey (another approval's, an
// unknown key, a replay), the bot's limits refusing before any card, a purchase confirmed with the owner's passkey
// drawing on the wallet they linked, identical purchases with their own challenges and limits holding across
// approvals waiting together, buy and bank_accounts offered only where payments and bank data are, Stripe's wallet
// link, bank links refused without balance and listed once linked, their monthly fee, and deletion removing them.
// From the Worker's payments.test.ts, with its card-number case: the card is fetched from the provider by the id the
// approving process stored, here in another process than the one that issued it, and only the bridge sees it;
// the bot objects' calls became the routes, the bot's tools and bots-core's payments, and the stubbed passkey verifier
// a real passkey (support/passkey.ts) checked by the server.
import {
	acquireComputer,
	type BotActionsConfig,
	type BotComputersConfig,
	computerFillCard,
	gateContext,
	offeredToolNames,
	purchaseCredential,
	verifySpend,
} from "@knightcode/bots-adapters";
import { FakeComputerProvider } from "@knightcode/bots-adapters/testing";
import { PlaidClient } from "@knightcode/bots-adapters/providers/finance/plaid";
import { StripeLinkProvider } from "@knightcode/bots-adapters/providers/payment-wallet/stripe";
import { gate } from "@knightcode/bots-core/approvals";
import { balance, grantCredits, setCountry, unitCost } from "@knightcode/bots-core/billing";
import {
	bankAccounts,
	buyTool,
	CardsUnavailable,
	checkLimits,
	fillCardTool,
	linkBank,
	renewBankLinks,
	setLimit,
	spendChallenge,
} from "@knightcode/bots-core/payments";
import { scopedDatabase } from "@knightcode/bots-db";
import { testServerUrl } from "@knightcode/bots-db/testing";
import type { Approval, Finance, InboxItem, Payments } from "@knightcode/bots-protocol";
import type { Sql } from "@knightcode/bots-ports";
import { createEmulator, type Emulator } from "emulate";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accountWithBot, type ApiHarness, type Browser, openApiHarness, socketTicket, uiSocket } from "./support/api-harness.ts";
import { type TestPasskey, testPasskey } from "./support/passkey.ts";
import { PLAID_TEST, startPlaid } from "./support/plaid-emulator.ts";

const STRIPE_KEY = "sk_test_knightcode_bots";

describe.skipIf(!testServerUrl)("payments", () => {
	let harness: ApiHarness;
	let front = "";
	let started: Awaited<ReturnType<ApiHarness["start"]>>;
	let pool: pg.Pool;
	let stripe: Emulator;
	let plaid: Awaited<ReturnType<typeof startPlaid>>;
	let actions: BotActionsConfig;
	let computers: BotComputersConfig;
	/** The one fake machine every computer here runs on. */
	const machine = new FakeComputerProvider();

	beforeAll(async () => {
		harness = await openApiHarness();
		stripe = await createEmulator({ service: "stripe", port: 0, seed: { stripe: {} } } as never);
		plaid = await startPlaid();
		// Test mode's payments: each approved purchase gets its own single-use test card, and nothing is charged.
		started = await harness.start({
			idleMs: 30_000,
			payments: { stripe: { secretKey: STRIPE_KEY, apiUrl: stripe.url, testPayments: true, paymentsCountries: "US" }, bank: new PlaidClient({ ...PLAID_TEST, apiUrl: plaid.url }) },
			computerProvider: () => machine,
		});
		front = started.base;
		pool = new pg.Pool({ connectionString: harness.database.runtimeUrl, max: 4 });
		const { models, kek, jobs } = started.composition;
		actions = { pool, database: scopedDatabase(pool), models, kek, jobs };
		computers = { pool, database: scopedDatabase(pool), jobs, storage: started.composition.storage, kek, provider: () => machine };
	}, 180_000);

	afterAll(async () => {
		await pool?.end();
		await plaid?.close();
		await stripe?.close();
		await harness?.close();
	});

	const inAccount = <T>(accountId: string, work: (sql: Sql) => Promise<T>) => scopedDatabase(pool).account(accountId, work);
	const finance = () => ({ database: scopedDatabase(pool), kek: started.composition.kek, bank: new PlaidClient({ ...PLAID_TEST, apiUrl: plaid.url }) });
	/** An account in `country` with a bot, and a passkey stored as the account's. */
	const account = async (name: string, country = "US") => {
		await fetch(`${harness.models.url.replace(/\/v1$/, "")}/__script`, { method: "POST", body: JSON.stringify({ byBot: { [name]: "ok" } }) });
		const made = await accountWithBot(front, name);
		await inAccount(made.accountId, (sql) => setCountry(sql, made.accountId, country));
		const passkey = await testPasskey();
		await harness.database.query("INSERT INTO passkeys (id, account_id, public_key, counter, created_at) VALUES ($1, $2, $3, 0, $4)", [passkey.id, made.accountId, Buffer.from(passkey.publicKey), Date.now()]);
		return { ...made, passkey };
	};
	/** The bot's buy tool, as its extension holds it. */
	const buy = (accountId: string, botId: string) => {
		const tool = buyTool({
			spendCheck: (amount) => inAccount(accountId, (sql) => checkLimits(sql, botId, amount)),
			gate: (intent, options) => gate(gateContext(actions, accountId, botId), intent, options),
		});
		return async (args: Record<string, unknown>) => {
			const result = (await tool.execute(args as never, undefined as never, undefined as never)) as { output: { text: string }[]; isError?: boolean };
			return { text: result.output.map((block) => block.text).join(""), isError: result.isError ?? false };
		};
	};
	const pending = async (client: Browser, botId: string) =>
		((await (await client.get(`/api/approvals?botId=${botId}`)).json()) as { approvals: Approval[] }).approvals.filter((approval) => approval.state === "pending");
	/** Allows `approval`, confirmed with `passkey` (or with none). */
	const allow = async (client: Browser, approval: Approval, passkey?: TestPasskey) =>
		(
			(await (
				await client.post(`/api/approvals/${approval.id}`, {
					decision: "allow",
					...(passkey ? { passkey: await passkey.assert(spendChallenge(approval.digest), harness.origin) } : {}),
				})
			).json()) as { result: string }
		).result;
	const purchases = async (botId: string) => (await harness.database.query("SELECT item FROM purchases WHERE bot_id = $1", [botId])).rows;

	it("refuses a passkey assertion made for another approval, an unknown passkey and a replay", async () => {
		const { accountId, passkey } = await account("Signer");
		const database = scopedDatabase(pool);
		const check = (digest: string, assertion: unknown) => verifySpend(database, harness.origin, accountId, digest, assertion);
		// Made for a different approval: refused before any key is looked up.
		expect(await check("digest-of-this-purchase", await passkey.assert(spendChallenge("digest-of-another"), harness.origin))).toBe(false);
		// The right challenge from a passkey the account does not have.
		const stranger = await testPasskey();
		expect(await check("digest-of-this-purchase", await stranger.assert(spendChallenge("digest-of-this-purchase"), harness.origin))).toBe(false);
		expect(await check("d", { id: passkey.id, response: { clientDataJSON: "not json" } })).toBe(false);
		// The account's own passkey for this approval: confirmed once; the same assertion again is a replay.
		const assertion = await passkey.assert(spendChallenge("digest-of-this-purchase"), harness.origin);
		expect(await check("digest-of-this-purchase", assertion)).toBe(true);
		expect(await check("digest-of-this-purchase", assertion)).toBe(false);
		// Made on another site: refused.
		expect(await check("digest-of-this-purchase", await passkey.assert(spendChallenge("digest-of-this-purchase"), "https://phish.example"))).toBe(false);
	}, 60_000);

	it("refuses a purchase above the bot's limit without a card or an approval", async () => {
		const { client, accountId, bot } = await account("Buyer");
		await inAccount(accountId, (sql) => setLimit(sql, accountId, bot.id, { perPurchase: 5_000, perMonth: 20_000 }));
		const result = await buy(accountId, bot.id)({ merchant: "Shop", amount: 7_500, currency: "usd", item: "Desk lamp" });
		expect(result).toMatchObject({ isError: true, text: expect.stringMatching(/limit of 50 per purchase/) });
		expect(await pending(client, bot.id)).toEqual([]);
		expect(await purchases(bot.id)).toEqual([]);
	}, 60_000);

	it("a purchase draws on the wallet the owner linked in Settings, and only their passkey confirms it", async () => {
		const { client, accountId, bot, passkey } = await account("Shopper");
		expect(((await (await client.post("/api/settings/payments/link", {})).json()) as { url: string }).url).toMatch(/wallet=linked/);
		const payments = (await (await client.put("/api/settings/payments/limits", { limits: [{ botId: bot.id, perPurchase: 50, perMonth: 200 }] })).json()) as Payments;
		expect(payments).toEqual({ available: true, linked: true, limits: [{ botId: bot.id, perPurchase: 50, perMonth: 200 }] });
		expect((await buy(accountId, bot.id)({ merchant: "Shop", amount: 2_500, currency: "usd", item: "Desk lamp" })).text).toMatch(/passkey/);
		const [card] = await pending(client, bot.id);
		expect(card!.action.spend).toEqual({ merchant: "Shop", amount: 25, currency: "USD", item: "Desk lamp" });
		// Allowed without the passkey: refused, and still waiting.
		expect(await allow(client, card!)).toBe("revoked");
		expect(await purchases(bot.id)).toEqual([]);
		expect(await allow(client, card!, passkey)).toBe("ok");
		expect(await purchases(bot.id)).toEqual([{ item: "Desk lamp" }]);
		const inbox = ((await (await client.get("/api/inbox")).json()) as { items: InboxItem[] }).items;
		expect(inbox).toContainEqual(expect.objectContaining({ kind: "review", botId: bot.id, title: "Bought Desk lamp from Shop", detail: "25 USD" }));
	}, 60_000);

	it("never puts a filled card number in the bot's answers, the logs or the database; only the bridge gets it", async () => {
		const CARD = "4242424242424242";
		const { client, accountId, bot, passkey } = await account("Carder");
		await inAccount(accountId, (sql) => grantCredits(sql, accountId, 1_000, `grant-${crypto.randomUUID()}`));
		await client.post("/api/settings/payments/link", {});
		await client.put("/api/settings/payments/limits", { limits: [{ botId: bot.id, perPurchase: 50, perMonth: 200 }] });
		const logged: string[] = [];
		const originals = { log: console.log, error: console.error, warn: console.warn, info: console.info };
		for (const method of ["log", "error", "warn", "info"] as const) console[method] = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
		try {
			const asked = await buy(accountId, bot.id)({ merchant: "Shop", amount: 2_500, currency: "usd", item: "Desk lamp" });
			const [card] = await pending(client, bot.id);
			// Approved through the server: the server's process issues the credential and keeps only its id.
			expect(await allow(client, card!, passkey)).toBe("ok");
			// The bot's step runs here, another process: fill_card fetches the card from the provider by that id.
			const payments = { stripe: { secretKey: STRIPE_KEY, apiUrl: stripe.url, testPayments: true, paymentsCountries: "US" }, appOrigin: front };
			const held = await acquireComputer(computers, accountId, bot.id, "run");
			expect(held).toMatchObject({ holdId: expect.any(String) });
			const fillCard = fillCardTool({
				credential: (approvalId) => purchaseCredential(payments, scopedDatabase(pool), accountId, bot.id, approvalId),
				fill: (ref, value, label) => computerFillCard(computers, accountId, bot.id, { ref, value, label }),
			});
			const run = async (args: Record<string, unknown>) => {
				const result = (await fillCard.execute(args as never, undefined as never, undefined as never)) as { output: { text: string }[]; isError?: boolean };
				return { text: result.output.map((block) => block.text).join(""), isError: result.isError ?? false };
			};
			const filled = await run({ approvalId: card!.id, ref: "17", field: "number" });
			expect(filled).toEqual({ text: "Filled the card's number for Shop.", isError: false });
			// Another approval's id, or none: no card.
			expect((await run({ approvalId: "appr_other", ref: "17", field: "number" })).isError).toBe(true);
			for (const text of [asked.text, filled.text, ...logged]) expect(text).not.toContain(CARD);
			const stored = await harness.database.query("SELECT row_to_json(p)::text AS row FROM purchases p WHERE bot_id = $1", [bot.id]);
			expect(stored.rows).toHaveLength(1);
			expect(stored.rows[0].row).not.toContain(CARD);
			expect(stored.rows[0].row).toMatch(/"credential_id":"tc_/);
			// The number went only to the bridge, as a masked fill.
			expect(machine.browserRequests.filter((request) => request.action === "fill")).toEqual([{ action: "fill", ref: "17", secret: CARD }]);
		} finally {
			Object.assign(console, originals);
		}
	}, 60_000);

	it("identical purchases get their own challenges, and limits hold across approvals waiting together", async () => {
		const { client, accountId, bot, passkey } = await account("Limiter");
		await client.post("/api/settings/payments/link", {});
		await inAccount(accountId, (sql) => setLimit(sql, accountId, bot.id, { perPurchase: 6_000, perMonth: 10_000 }));
		const order = { merchant: "Shop", amount: 6_000, currency: "usd", item: "Chair" };
		await buy(accountId, bot.id)(order);
		await buy(accountId, bot.id)(order);
		const [first, second] = await pending(client, bot.id);
		// The same purchase twice: two challenges, so one passkey assertion cannot confirm both.
		expect(first!.digest).not.toBe(second!.digest);
		expect(spendChallenge(first!.digest)).not.toBe(spendChallenge(second!.digest));
		const forFirst = await passkey.assert(spendChallenge(first!.digest), harness.origin);
		expect((await (await client.post(`/api/approvals/${second!.id}`, { decision: "allow", passkey: forFirst })).json()) as { result: string }).toEqual(expect.objectContaining({ result: "revoked" }));
		// Both allowed: only the first fits the monthly limit when its credential is issued.
		expect(await allow(client, first!, passkey)).toBe("ok");
		await allow(client, second!, passkey);
		expect(await purchases(bot.id)).toEqual([{ item: "Chair" }]);
	}, 60_000);

	it("offers buy and bank_accounts only where payments and bank data are available", async () => {
		const tools = async (name: string, country: string) => {
			const { client, bot } = await account(name, country);
			const socket = await uiSocket(front, await socketTicket(client));
			socket.send({ type: "subscribe", botId: bot.id });
			await expect.poll(() => socket.view(bot.id), { timeout: 10_000 }).toBeDefined();
			socket.send({ type: "submit", botId: bot.id, text: "hello", requestId: `r-${name}` });
			await expect.poll(() => started.api.runner.held(bot.id), { timeout: 20_000 }).toBeDefined();
			socket.ws.close();
			return offeredToolNames(started.api.runner.held(bot.id)!);
		};
		const abroad = await tools("Abroad", "IN");
		expect(abroad).not.toContain("buy");
		expect(abroad).not.toContain("bank_accounts");
		const home = await tools("Home", "US");
		expect(home).toEqual(expect.arrayContaining(["buy", "bank_accounts"]));
	}, 60_000);

	it("links a Stripe wallet against the Stripe emulator, and issues no credential until agent payments access exists", async () => {
		const link = new StripeLinkProvider({ secretKey: STRIPE_KEY, apiUrl: stripe.url });
		const wallet = await link.linkWallet({ accountId: "acct-wallet", returnUrl: "https://bots.knightcode.dev/settings/payments" });
		expect(wallet.customerId).toMatch(/^cus_/);
		expect(wallet.url).toMatch(/^https?:\/\//);
		const purchase = { merchant: "Shop", amount: 2_500, currency: "usd", item: "Desk lamp", customerId: wallet.customerId };
		await expect(link.requestCredential({ ...purchase, acceptsSharedTokens: true })).rejects.toThrow(CardsUnavailable);
		await expect(link.requestCredential({ ...purchase, acceptsSharedTokens: false })).rejects.toThrow(CardsUnavailable);
	});

	it("refuses to link a bank with too little balance, lists accounts from Plaid once linked, and deletion removes the link", async () => {
		const poor = await account("Poor");
		expect((await poor.client.post("/api/finance/link/complete", { publicToken: "public-poor" })).status).toBe(402);
		const rich = await account("Rich");
		await inAccount(rich.accountId, (sql) => grantCredits(sql, rich.accountId, 1_000, `grant-${crypto.randomUUID()}`));
		expect(((await (await rich.client.post("/api/finance/link", {})).json()) as { linkToken: string }).linkToken).toBe("link-sandbox-123");
		const linked = (await (await rich.client.post("/api/finance/link/complete", { publicToken: "public-rich" })).json()) as Finance;
		expect(linked.accounts.map((account) => [account.name, account.mask, account.balance, account.type])).toEqual([
			["Everyday Checking", "0042", 1520.35, "bank"],
			["Rewards Card", "9911", 245.1, "card"],
		]);
		// The token is kept sealed, never in the clear.
		const { rows } = await harness.database.query<{ sealed_token: string }>("SELECT sealed_token FROM bank_links WHERE account_id = $1", [rich.accountId]);
		expect(rows[0]!.sealed_token).not.toContain("access-rich");
		// Deleting the account removes the link at Plaid first.
		const deleted = (await (await fetch(`${front}/__dev/delete`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ accountId: rich.accountId }) })).json()) as { revoked: { plaid: number } };
		expect(deleted.revoked.plaid).toBe(1);
		await expect(new PlaidClient({ ...PLAID_TEST, apiUrl: plaid.url }).accounts("access-rich")).rejects.toThrow(/400/);
	}, 60_000);

	it("a bank link pays each month for every account it returns, and an unpaid one is removed after seven days", async () => {
		const { accountId } = await account("Monthly");
		const monthly = 2 * unitCost("bank");
		await inAccount(accountId, (sql) => grantCredits(sql, accountId, monthly * 2, `grant-${crypto.randomUUID()}`));
		expect(await linkBank(finance(), accountId, "public-monthly")).not.toBe("insufficient");
		const credits = async () => (await inAccount(accountId, (sql) => balance(sql, accountId))).credits;
		expect(await credits()).toBe(monthly);
		const day = 24 * 3600_000;
		// A month on: the second month is paid.
		await renewBankLinks(finance(), accountId, Date.now() + 31 * day);
		expect(await credits()).toBe(0);
		// Another month on, nothing left: unpaid, still linked during the grace, and the owner told.
		await renewBankLinks(finance(), accountId, Date.now() + 61 * day);
		expect(await bankAccounts(finance(), accountId)).toHaveLength(2);
		// Seven days later: removed here and at Plaid.
		expect(await renewBankLinks(finance(), accountId, Date.now() + 69 * day)).toBeUndefined();
		expect(await bankAccounts(finance(), accountId)).toEqual([]);
		await expect(new PlaidClient({ ...PLAID_TEST, apiUrl: plaid.url }).accounts("access-monthly")).rejects.toThrow(/400/);
		const titles = (await harness.database.query<{ title: string }>("SELECT title FROM inbox_items WHERE account_id = $1 ORDER BY created_at", [accountId])).rows.map((row) => row.title);
		expect(titles).toEqual(["A bank link's monthly fee could not be paid", "A bank link was removed"]);
	}, 60_000);
});
