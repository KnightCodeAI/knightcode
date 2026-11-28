// The billing, payments and finance routes (spec sections 16 and 22): the billing screen, Stripe Checkout for the plan
// and top-ups, cancelling, the spending limit and auto top-up, usage, the wallet and each bot's spending limits, and
// bank links. Copied from the Worker's api/settings.ts and api/work.ts (listUsage) and the user object's billing and
// payments methods; their edges changed to bots-core's billing and payments in the account's scope and the Stripe and
// Plaid providers.
import type { Principal } from "@knightcode/bots-core/auth";
import {
	accountAllows,
	billingState,
	billingView,
	markCancelAtPeriodEnd,
	setAutoTopUp,
	capStates,
	setSpendingLimit,
	usageRows,
} from "@knightcode/bots-core/billing";
import {
	type FinanceConfig,
	financeView,
	linkBank,
	paymentsView,
	setSpendLimits,
	setWallet,
	unlinkBank,
} from "@knightcode/bots-core/payments";
import { armBankRenewal, type BotPaymentsConfig, budgetChanged } from "@knightcode/bots-adapters";
import { computerName } from "@knightcode/bots-core/computers";
import type { JobAdder } from "@knightcode/bots-adapters/providers/jobs/graphile";
import {
	paymentsProviderFor,
	stripeBillingFor,
	TopUpTooSmall,
} from "@knightcode/bots-adapters/providers/payment-wallet/stripe";
import type { Sql } from "@knightcode/bots-ports";
import type { Handlers, RouteDependencies } from "./routes.ts";
import { HttpError } from "./routes.ts";

/** What the billing routes run on: Stripe, bank data (when set up), the site's origin for Checkout's return. */
export interface BillingRoutes {
	payments: BotPaymentsConfig;
	finance?: FinanceConfig;
	appOrigin: string;
	jobs: Pick<JobAdder, "add" | "remove">;
}

const inAccount = <T>(deps: RouteDependencies, principal: Principal, work: (sql: Sql) => Promise<T>): Promise<T> =>
	deps.database.account(principal.accountId, work);

const stripeFor = (deps: RouteDependencies) => {
	const stripe = stripeBillingFor(deps.billingRoutes.payments.stripe);
	if (!stripe) throw new HttpError(503, "billing_unavailable", "billing is not set up");
	return stripe;
};

const financeFor = (deps: RouteDependencies) => {
	if (!deps.billingRoutes.finance) throw new HttpError(503, "finance_unavailable", "bank data is not set up");
	return deps.billingRoutes.finance;
};

const billingOf = (deps: RouteDependencies, principal: Principal) =>
	inAccount(deps, principal, (sql) => billingView(sql, principal.accountId));

export const BILLING_HANDLERS: Handlers = {
	getBilling: async (deps, principal) => billingOf(deps, principal),
	subscribe: async (deps, principal) =>
		stripeFor(deps).checkoutPlan({
			accountId: principal.accountId,
			returnUrl: `${deps.billingRoutes.appOrigin}/settings/billing`,
		}),
	// Stripe first: the plan shows as ending only once Stripe will no longer charge for it.
	cancelSubscription: async (deps, principal) => {
		const customer = (await inAccount(deps, principal, (sql) => billingState(sql, principal.accountId))).stripeCustomer;
		if (!customer) throw new HttpError(409, "no_plan", "there is no plan to cancel");
		await stripeFor(deps).cancelAtPeriodEnd(customer);
		await inAccount(deps, principal, (sql) => markCancelAtPeriodEnd(sql, principal.accountId));
		return billingOf(deps, principal);
	},
	topUp: async (deps, principal, { amount }) => {
		try {
			return await stripeFor(deps).checkoutTopUp({
				accountId: principal.accountId,
				amountCents: Math.round(amount * 100),
				returnUrl: `${deps.billingRoutes.appOrigin}/settings/billing`,
			});
		} catch (error) {
			if (error instanceof TopUpTooSmall) throw new HttpError(400, "too_small", error.message);
			throw error;
		}
	},
	setSpendingLimit: async (deps, principal, { limit }) => {
		const names = await inAccount(deps, principal, async (sql) => {
			await setSpendingLimit(sql, principal.accountId, limit === null ? null : Math.round(limit * 100));
			// The shared computer, and each bot's own: a running one stops now when the next block cannot be had.
			const { rows } = await sql.query<{ bot_id: string }>("SELECT bot_id FROM bot_settings WHERE value->>'privateComputer' = 'true'");
			return [computerName(principal.accountId), ...rows.map((row) => computerName(principal.accountId, row.bot_id))];
		});
		for (const name of names) await budgetChanged(deps.computerRoutes.config, name);
		return billingOf(deps, principal);
	},
	setAutoTopUp: async (deps, principal, { enabled, threshold, amount }) => {
		await inAccount(deps, principal, (sql) =>
			setAutoTopUp(sql, principal.accountId, {
				enabled,
				...(threshold !== undefined ? { threshold } : {}),
				...(amount !== undefined ? { amount } : {}),
			}),
		);
		return billingOf(deps, principal);
	},
	listUsage: async (deps, principal, { from, to }) => ({ rows: await inAccount(deps, principal, (sql) => usageRows(sql, from, to)) }),
	usageCaps: async (deps, principal) => ({ caps: await inAccount(deps, principal, (sql) => capStates(sql, principal.accountId)) }),

	getPayments: async (deps, principal) =>
		inAccount(deps, principal, (sql) =>
			paymentsView(sql, principal.accountId, deps.billingRoutes.payments.stripe.paymentsCountries),
		),
	linkWallet: async (deps, principal) => {
		const provider = paymentsProviderFor(deps.billingRoutes.payments.stripe);
		if (!provider) throw new HttpError(503, "payments_unavailable", "payments are not set up");
		const wallet = await provider.linkWallet({
			accountId: principal.accountId,
			returnUrl: `${deps.billingRoutes.appOrigin}/settings/payments`,
		});
		await inAccount(deps, principal, (sql) => setWallet(sql, principal.accountId, wallet.customerId));
		return { url: wallet.url };
	},
	setSpendLimits: async (deps, principal, { limits }) =>
		inAccount(deps, principal, async (sql) => {
			await setSpendLimits(sql, principal.accountId, limits);
			return paymentsView(sql, principal.accountId, deps.billingRoutes.payments.stripe.paymentsCountries);
		}),

	getFinance: async (deps, principal) => financeView(deps.billingRoutes.finance, principal.accountId),
	linkBank: async (deps, principal) => {
		const finance = financeFor(deps);
		const state = await inAccount(deps, principal, async (sql) => ({
			allowed: await accountAllows(sql, principal.accountId, "bank"),
			country: (await billingState(sql, principal.accountId)).country,
		}));
		if (!state.allowed) throw new HttpError(402, "plan", "bank links are not available on this plan");
		return { linkToken: await finance.bank.linkToken(principal.accountId, state.country ?? "US") };
	},
	completeBankLink: async (deps, principal, { publicToken }) => {
		const finance = financeFor(deps);
		const linked = await linkBank(finance, principal.accountId, publicToken);
		if (linked === "insufficient") throw new HttpError(402, "insufficient", "not enough credit for the month's bank-link fee");
		// The next month's fee is paid when it is due.
		await armBankRenewal(finance, deps.billingRoutes.jobs, principal.accountId);
		return financeView(finance, principal.accountId);
	},
	unlinkBank: async (deps, principal, { id }) => {
		const finance = financeFor(deps);
		await unlinkBank(finance, principal.accountId, id);
		await armBankRenewal(finance, deps.billingRoutes.jobs, principal.accountId);
		return { ok: true as const };
	},
};
