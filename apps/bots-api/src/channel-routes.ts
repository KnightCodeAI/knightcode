// The channels' routes (spec section 10): Settings' chat apps (links, codes, Slack's install and DMs) and a bot's
// email address. Copied from the Worker's api/settings.ts (getChannels to deleteChannelLink) and api/bots.ts
// (claimBotAddress); their edges changed from the user object and D1 to bots-core's channels and mail in the
// account's scope.
import { checkName } from "@knightcode/bots-protocol";
import { readAccount } from "@knightcode/bots-core/account";
import { botEntity, BotError, ownedBot } from "@knightcode/bots-core/bots";
import { channels, deleteChannelLink, linkCode, linkSlackDms, updateChannelLink } from "@knightcode/bots-core/channels";
import { AddressRefused, claimBotAddress } from "@knightcode/bots-core/mail";
import { appendAccountEvent } from "@knightcode/bots-db";
import type { Sql } from "@knightcode/bots-ports";
import type { Principal } from "@knightcode/bots-core/auth";
import type { Handlers, RouteDependencies } from "./routes.ts";
import { HttpError } from "./routes.ts";

/** What the channel routes need besides the shared dependencies. */
export interface ChannelRoutes {
	/** The bots' mail domain (MAIL_DOMAIN). */
	mailDomain: string;
	/** Where "Add to Slack" sends the browser; undefined when the Slack app is not set up. */
	slackInstallUrl?(accountId: string): Promise<string>;
}

const inAccount = <T>(deps: RouteDependencies, principal: Principal, work: (sql: Sql) => Promise<T>): Promise<T> =>
	deps.database.account(principal.accountId, async (sql) => {
		try {
			return await work(sql);
		} catch (error) {
			if (error instanceof BotError) throw new HttpError(error.status, error.code, error.message);
			throw error;
		}
	});

export const CHANNEL_HANDLERS: Handlers = {
	getChannels: async (deps, principal) => inAccount(deps, principal, (sql) => channels(sql, principal.accountId)),
	createTelegramCode: async (deps, principal, { botId }) =>
		inAccount(deps, principal, async (sql) => linkCode(sql, principal.accountId, "telegram", await ownedBot(sql, botId))),
	createSlackChannelCode: async (deps, principal, { botId }) =>
		inAccount(deps, principal, async (sql) => linkCode(sql, principal.accountId, "slack", await ownedBot(sql, botId))),
	slackInstall: async (deps, principal) => {
		const installUrl = deps.channelRoutes.slackInstallUrl;
		if (!installUrl) throw new HttpError(503, "unavailable", "Slack is not set up");
		return { url: await installUrl(principal.accountId) };
	},
	linkSlackDms: async (deps, principal, { botId }) =>
		inAccount(deps, principal, async (sql) => linkSlackDms(sql, principal.accountId, await ownedBot(sql, botId))),
	updateChannelLink: async (deps, principal, { id, botId, mode, rules }) => {
		const link = await inAccount(deps, principal, async (sql) => {
			if (botId) await ownedBot(sql, botId);
			return updateChannelLink(sql, principal.accountId, id, {
				...(botId !== undefined ? { botId } : {}),
				...(mode !== undefined ? { mode } : {}),
				...(rules !== undefined ? { rules } : {}),
			});
		});
		if (!link) throw new HttpError(404, "not_found", `no channel link ${id}`);
		return link;
	},
	deleteChannelLink: async (deps, principal, { id }) => {
		await inAccount(deps, principal, (sql) => deleteChannelLink(sql, principal.accountId, id));
		return { ok: true };
	},

	claimBotAddress: async (deps, principal, { botId, local }) => {
		const result = checkName(local);
		if (result !== "ok") return { result };
		const claimed = await inAccount(deps, principal, async (sql) => {
			const owned = await ownedBot(sql, botId);
			const handle = (await readAccount(sql, principal.accountId)).handle ?? "you";
			try {
				const address = await claimBotAddress(sql, deps.channelRoutes.mailDomain, { address: `${local}.${handle}@${deps.channelRoutes.mailDomain}`, botId: owned, accountId: principal.accountId });
				return { address, bot: await botEntity(sql, principal.accountId, owned) };
			} catch (error) {
				if (error instanceof AddressRefused) return undefined;
				throw error;
			}
		});
		if (!claimed) return { result: "taken" as const };
		await appendAccountEvent(deps.pool, principal.accountId, { kind: "bot", bot: claimed.bot });
		return { result: "ok" as const, address: claimed.address };
	},
};
