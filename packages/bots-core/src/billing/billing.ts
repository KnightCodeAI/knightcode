// The account's plan and billing view (spec section 16): the plan status Stripe's events set (never overridden by an
// older event), its dates, the Stripe customer, receipts, the auto top-up setting and the account's country (which
// decides where payments and bank data are offered); reservations that a lapsed plan or the trial refuse; and the
// view the billing screen shows. Copied from the Worker's user object (plan, planAllows, applyBilling, reserve,
// billing, cancelAtPeriodEnd, setAutoTopUp, stripeCustomer, country) and account-state (autoTopUp, receipts); the
// user_meta rows became one account document, `billing`, changed under its row's lock.
import type { Billing } from "@knightcode/bots-protocol";
import type { Sql } from "@knightcode/bots-ports";
import { readDoc, updateDoc, writeDoc } from "../account/docs.ts";
import {
	balance,
	grantCredits,
	type MeteredKind,
	type Reservation,
	reserve,
	revokeCredits,
	unitCost,
} from "./balance.ts";
import { type Feature, PLAN, type PlanStatus, planAllows } from "./plans.ts";
import type { BillingChange } from "./webhooks.ts";

/** What Stripe told us of the plan, and the account's country. */
export interface BillingState {
	plan?: PlanStatus;
	/** The newest plan event's time: an older event never overrides it. */
	planAt?: number;
	trialEndsAt?: number;
	renewsAt?: number;
	cancelAtPeriodEnd?: boolean;
	stripeCustomer?: string;
	/** Per charge, the refunded total already taken back. */
	refunded?: Record<string, number>;
	/** ISO 3166-1 alpha-2. */
	country?: string;
}

export type AutoTopUp = Billing["autoTopUp"];
export type Receipt = Billing["receipts"][number];

const BILLING = "billing";
const RECEIPTS = "receipts";
const AUTO_TOP_UP = "auto-top-up";

/** The account's billing state. Runs in the account's scope. */
export function billingState(sql: Sql, accountId: string): Promise<BillingState> {
	return readDoc<BillingState>(sql, accountId, BILLING, () => ({}));
}

/** The account's plan status: "none" until Stripe tells otherwise. */
export async function plan(sql: Sql, accountId: string): Promise<PlanStatus> {
	return (await billingState(sql, accountId)).plan ?? "none";
}

/** Whether the account's plan allows `feature`. */
export async function accountAllows(sql: Sql, accountId: string, feature: Feature): Promise<boolean> {
	return planAllows(await plan(sql, accountId), feature);
}

/** Holds credit for metered work, unless the plan refuses it: a lapsed plan stops every extra, the trial has no bank links or Composio overage. */
export async function reserveFor(
	sql: Sql,
	accountId: string,
	kind: MeteredKind,
	units: number,
): Promise<Reservation | "insufficient"> {
	const feature: Feature = kind === "bank" ? "bank" : kind === "composio" ? "composio_overage" : "computer";
	if (!(await accountAllows(sql, accountId, feature))) return "insufficient";
	return reserve(sql, accountId, kind, units);
}

/** One verified Stripe event's changes; grants and refunds are keyed, so replays change nothing. */
export async function applyBilling(sql: Sql, accountId: string, changes: readonly BillingChange[]): Promise<void> {
	for (const change of changes) {
		if (change.type === "plan")
			await updateDoc<BillingState>(
				sql,
				accountId,
				BILLING,
				() => ({}),
				(current) => {
					// Stripe redelivers and reorders events: only a change at least as new as the last one applies.
					if (change.at < (current.planAt ?? -1)) return;
					const next: BillingState = { ...current, plan: change.status, planAt: change.at };
					// A subscription event brings its dates: the trial's end, the next renewal, and whether it ends there instead.
					if (change.dates) {
						const { trialEndsAt, renewsAt, cancelAtPeriodEnd } = change.dates;
						delete next.trialEndsAt;
						delete next.renewsAt;
						delete next.cancelAtPeriodEnd;
						if (change.status === "trialing" && trialEndsAt !== undefined) next.trialEndsAt = trialEndsAt;
						if (renewsAt !== undefined) next.renewsAt = renewsAt;
						if (cancelAtPeriodEnd) next.cancelAtPeriodEnd = true;
					}
					return next;
				},
			);
		else if (change.type === "country") await setCountry(sql, accountId, change.country);
		else if (change.type === "customer")
			await updateDoc<BillingState>(
				sql,
				accountId,
				BILLING,
				() => ({}),
				(current) => ({ ...current, stripeCustomer: change.id }),
			);
		else if (change.type === "grant") {
			const added = await grantCredits(sql, accountId, change.cents, change.key);
			// The Receipts list (dollars), once per payment.
			if (added && change.receipt) {
				const receipt: Receipt = {
					id: change.key,
					at: Date.now(),
					amount: change.receipt.amount / 100,
					fee: change.receipt.fee / 100,
					credited: change.cents / 100,
				};
				await updateDoc<Receipt[]>(
					sql,
					accountId,
					RECEIPTS,
					() => [],
					(receipts) => [receipt, ...receipts].slice(0, 100),
				);
			}
		} else {
			// What was refunded comes off at the rate it was bought; only the part not already taken back.
			let applied = 0;
			await updateDoc<BillingState>(
				sql,
				accountId,
				BILLING,
				() => ({}),
				(current) => {
					applied = current.refunded?.[change.chargeId] ?? 0;
					if (change.refundedTotal <= applied) return;
					return { ...current, refunded: { ...current.refunded, [change.chargeId]: change.refundedTotal } };
				},
			);
			if (change.refundedTotal <= applied) continue;
			const cents = Math.floor(change.refundedTotal / 1.1) - Math.floor(applied / 1.1);
			if (cents > 0) await revokeCredits(sql, accountId, cents, `refund:${change.chargeId}:${change.refundedTotal}`);
		}
	}
}

/** The billing screen: plan and dates, this month's computer hours, storage, credits, limit, auto top-up, receipts. */
export async function billingView(sql: Sql, accountId: string): Promise<Billing> {
	const state = await billingState(sql, accountId);
	const status = state.plan ?? "none";
	const current = await balance(sql, accountId);
	const { rows: files } = await sql.query<{ total: string | null }>("SELECT SUM(size) AS total FROM files");
	// This month's computer time (UTC), the period the plan's hours and the spending limit both count in.
	const now = new Date();
	const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
	const { rows: computer } = await sql.query<{ total: string | null }>(
		"SELECT SUM(used) AS total FROM reservations WHERE kind = 'computer' AND state = 'settled' AND created_at >= $1",
		[monthStart],
	);
	const computerCents = Number(computer[0]?.total ?? 0);
	const live = status === "trialing" || status === "active";
	const ends = state.trialEndsAt ?? state.renewsAt;
	return {
		plan: status === "trialing" ? "trial" : status,
		...(state.trialEndsAt !== undefined ? { trialEndsAt: state.trialEndsAt } : {}),
		...(state.renewsAt !== undefined && !state.cancelAtPeriodEnd ? { renewsAt: state.renewsAt } : {}),
		...(state.cancelAtPeriodEnd && live && ends !== undefined ? { endsAt: ends } : {}),
		// Hours come only with a plan: the trial's few, or the paid plan's; without one the computer runs on credits.
		computerHours: {
			used: Math.round((computerCents / unitCost("computer") / 12) * 10) / 10,
			included: status === "trialing" ? PLAN.trialComputerHours : status === "active" ? PLAN.includedComputerHours : 0,
		},
		storage: { usedBytes: Number(files[0]?.total ?? 0), includedBytes: PLAN.storageGb * 1024 ** 3 },
		credits: current.credits / 100,
		spendingLimit: current.limit === null ? null : current.limit / 100,
		autoTopUp: await readDoc<AutoTopUp>(sql, accountId, AUTO_TOP_UP, () => ({ enabled: false })),
		receipts: await readDoc<Receipt[]>(sql, accountId, RECEIPTS, () => []),
	};
}

/** The plan ends at its period's end: Stripe was told first (the caller), so nothing more is charged. */
export async function markCancelAtPeriodEnd(sql: Sql, accountId: string): Promise<void> {
	await updateDoc<BillingState>(
		sql,
		accountId,
		BILLING,
		() => ({}),
		(current) => ({ ...current, cancelAtPeriodEnd: true }),
	);
}

/** Stores the auto top-up setting (shown on the billing screen). */
export async function setAutoTopUp(sql: Sql, accountId: string, value: AutoTopUp): Promise<void> {
	await writeDoc(sql, accountId, AUTO_TOP_UP, value);
}

/** Sets the account's country (ISO alpha-2), which decides whether payments and bank data are offered. */
export async function setCountry(sql: Sql, accountId: string, country: string): Promise<void> {
	await updateDoc<BillingState>(
		sql,
		accountId,
		BILLING,
		() => ({}),
		(current) => ({
			...current,
			country: country.toUpperCase().slice(0, 2),
		}),
	);
}
