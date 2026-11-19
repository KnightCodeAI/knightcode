// Settings (approvals, 1Password, payments, finance, home routing, Tailscale), channels, billing and recipe import.
import type { LocalModels } from "@knightcode/bots-protocol";
import { StripeBilling, TopUpTooSmall } from "../billing/stripe.ts";
import { appOrigin } from "../auth/oauth.ts";
import { slackInstallUrl } from "../channels/slack-install.ts";
import { accountBotIds, createBot } from "./bots.ts";
import { botOf, defined, type Handlers, HttpError, notFound, ownedBot, userOf } from "./http.ts";

/** A refusal the owner can act on, said as it is. */
const told = <T>(work: Promise<T>): Promise<T> =>
	work.catch((error: unknown) => {
		throw new HttpError(400, "local_models", (error instanceof Error ? error.message : String(error)).slice(0, 300));
	});

/** Every bot keeps the account's server list, so it knows its models without asking. */
async function shareLocalModels(env: Parameters<typeof userOf>[0], principal: Parameters<typeof userOf>[1], state: LocalModels): Promise<LocalModels> {
	for (const id of await accountBotIds(env, principal)) await botOf(env, id).setLocalModels(state.servers);
	return state;
}

const stripeFor = (env: Parameters<typeof userOf>[0]) => {
	if (!env.STRIPE_SECRET_KEY) throw new HttpError(503, "billing_unavailable", "billing is not set up");
	return new StripeBilling({ secretKey: env.STRIPE_SECRET_KEY, apiUrl: env.STRIPE_API_URL, planPrice: env.STRIPE_PLAN_PRICE, topUpProduct: env.STRIPE_TOPUP_PRODUCT });
};

export const settingsHandlers: Handlers = {
	listSecurityEvents: async (env, principal) => ({ events: await userOf(env, principal).securityEvents() }),
	getCodingSettings: async (env, principal) => userOf(env, principal).codingSettings(),
	setCodingModel: async (env, principal, { model }) =>
		userOf(env, principal)
			.setCodingModel(model)
			.catch((error: unknown) => {
				throw new HttpError(400, "invalid", (error instanceof Error ? error.message : String(error)).slice(0, 200));
			}),
	getBackupModels: async (env, principal) => ({ models: await userOf(env, principal).backupModels() }),
	setBackupModels: async (env, principal, { models }) => ({ models: await userOf(env, principal).setBackupModels(models) }),
	getApprovalSettings: async (env, principal) => userOf(env, principal).approvalSettings(),
	updateApprovalSettings: async (env, principal, patch) => userOf(env, principal).updateApprovalSettings(defined(patch)),
	// 1Password's agent sign-in is not built until its integration is settled (a human task).
	getOnePassword: async () => ({ connected: false, available: false }),
	connectOnePassword: async () => {
		throw new HttpError(503, "unavailable", "1Password sign-in is not available yet");
	},
	disconnectOnePassword: async () => ({ ok: true }),
	getPayments: async (env, principal) => userOf(env, principal).payments(),
	linkWallet: async (env, principal) => userOf(env, principal).linkWallet(`${appOrigin(env)}/settings/payments`),
	setSpendLimits: async (env, principal, { limits }) => userOf(env, principal).setSpendLimits(limits),
	getFinance: async (env, principal) => userOf(env, principal).finance(),
	linkBank: async (env, principal) => ({ linkToken: await userOf(env, principal).bankLinkToken() }),
	completeBankLink: async (env, principal, { publicToken }) => {
		const result = await userOf(env, principal).linkBank(publicToken);
		if (result === "insufficient") throw new HttpError(402, "insufficient", "not enough credit for the month's bank-link fee");
		return userOf(env, principal).finance();
	},
	unlinkBank: async (env, principal, { id }) => {
		await userOf(env, principal).unlinkBank(id);
		return { ok: true };
	},
	// The desktop app reads this to decide which private addresses it may connect to.
	getHomeRouting: async (env, principal) => (principal.client === "desktop" ? userOf(env, principal).homeRoutingForDesktop() : userOf(env, principal).homeRouting()),
	getLocalModels: async (env, principal) => userOf(env, principal).localModels(),
	findLocalModels: async (env, principal, { url, key, id }) => ({ models: await told(userOf(env, principal).findLocalModels(url, key, id)) }),
	saveLocalServer: async (env, principal, input) => shareLocalModels(env, principal, await told(userOf(env, principal).saveLocalServer(input))),
	removeLocalServer: async (env, principal, { id }) => shareLocalModels(env, principal, await userOf(env, principal).removeLocalServer(id)),
	updateHomeRouting: async (env, principal, patch) => userOf(env, principal).updateHomeRouting(defined(patch)),
	getTailscale: async (env, principal) => userOf(env, principal).tailscale(),
	joinTailscale: async (env, principal, { authKey, exitNode }) => userOf(env, principal).joinTailscale(authKey, exitNode),
	leaveTailscale: async (env, principal) => userOf(env, principal).leaveTailscale(),

	getChannels: async (env, principal) => userOf(env, principal).channels(),
	createTelegramCode: async (env, principal, { botId }) => userOf(env, principal).telegramCode(await ownedBot(env, principal, botId)),
	createSlackChannelCode: async (env, principal, { botId }) => userOf(env, principal).slackChannelCode(await ownedBot(env, principal, botId)),
	slackInstall: async (env, principal) => {
		if (!env.SLACK_CLIENT_ID) throw new HttpError(503, "unavailable", "Slack is not set up");
		return { url: await slackInstallUrl(env, principal.accountId) };
	},
	linkSlackDms: async (env, principal, { botId }) => userOf(env, principal).linkSlackDms(await ownedBot(env, principal, botId)),
	updateChannelLink: async (env, principal, { id, ...patch }) => {
		if (patch.botId) await ownedBot(env, principal, patch.botId);
		const link = await userOf(env, principal).updateChannelLink(id, defined(patch));
		if (!link) throw notFound(`channel link ${id}`);
		return link;
	},
	deleteChannelLink: async (env, principal, { id }) => {
		await userOf(env, principal).deleteChannelLink(id);
		return { ok: true };
	},

	getBilling: async (env, principal) => userOf(env, principal).billing(),
	subscribe: async (env, principal) => stripeFor(env).checkoutPlan({ accountId: principal.accountId, returnUrl: `${appOrigin(env)}/settings/billing` }),
	// Stripe first: the plan shows as ending only once Stripe will no longer charge for it.
	cancelSubscription: async (env, principal) => {
		const user = userOf(env, principal);
		const customer = await user.stripeCustomer();
		if (!customer) throw new HttpError(409, "no_plan", "there is no plan to cancel");
		await stripeFor(env).cancelAtPeriodEnd(customer);
		return user.cancelAtPeriodEnd();
	},
	topUp: async (env, principal, { amount }) => {
		try {
			return await stripeFor(env).checkoutTopUp({ accountId: principal.accountId, amountCents: Math.round(amount * 100), returnUrl: `${appOrigin(env)}/settings/billing` });
		} catch (error) {
			if (error instanceof TopUpTooSmall) throw new HttpError(400, "too_small", error.message);
			throw error;
		}
	},
	setSpendingLimit: async (env, principal, { limit }) => {
		const billing = await userOf(env, principal).setSpendingLimitDollars(limit);
		// The shared computer heard from the account; bots with a computer of their own tell theirs.
		for (const id of await accountBotIds(env, principal)) await botOf(env, id).computerBudgetChanged();
		return billing;
	},
	setAutoTopUp: async (env, principal, autoTopUp) => userOf(env, principal).setAutoTopUp(autoTopUp),

	importRecipe: async (env, principal, request) => {
		const { recipe } = request;
		const bot = await createBot(env, principal, {
			name: recipe.profile.name,
			...(request.model ? { model: request.model } : {}),
			instructions: recipe.profile.description,
		});
		const unmatchedPlugins = await botOf(env, bot.id).importRecipeParts(principal, request);
		return { bot: { ...bot, ...(await botOf(env, bot.id).entity(principal)) }, unmatchedPlugins };
	},
};
