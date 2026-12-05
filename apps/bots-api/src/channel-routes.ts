// The channels' routes (spec section 10): Settings' chat apps (links, codes, Slack's install and DMs) and a bot's
// email address. Copied from the Worker's api/settings.ts (getChannels to deleteChannelLink) and api/bots.ts
// (claimBotAddress); their edges changed from the user object and D1 to bots-core's channels and mail in the
// account's scope.
import { checkName } from "@knightcode/bots-protocol";
import { readAccount } from "@knightcode/bots-core/account";
import { botEntity, BotError, ownedBot } from "@knightcode/bots-core/bots";
import {
	CHAT_APP_HOW,
	CHAT_APPS,
	type ChatAppId,
	channels,
	deleteChannelLink,
	linkCode,
	linkSlackDms,
	updateChannelLink,
} from "@knightcode/bots-core/channels";
import { recordSecurityEvent } from "@knightcode/bots-core/account";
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
	/** The chat apps set up on this site (iMessage is always offered: it runs on the owner's Mac). */
	chatApps: readonly ChatAppId[];
	/** The owner's own iMessage server. */
	imessage: {
		connect(accountId: string, input: { url: string; password: string }): Promise<{ webhookUrl: string }>;
		disconnect(accountId: string): Promise<void>;
		status(accountId: string): Promise<{ url: string } | undefined>;
	};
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
	getChannels: async (deps, principal) => {
		const listed = await inAccount(deps, principal, (sql) => channels(sql, principal.accountId, deps.channelRoutes.mailDomain));
		const imessage = await deps.channelRoutes.imessage.status(principal.accountId).catch(() => undefined);
		return {
			...listed,
			chatApps: [...new Set([...deps.channelRoutes.chatApps, "imessage" as const])].map((id) => ({ id, name: CHAT_APPS[id], how: CHAT_APP_HOW[id] })),
			...(imessage ? { imessage } : {}),
		};
	},
	createChatAppCode: async (deps, principal, { app, botId }) => {
		if (app === "imessage" ? !(await deps.channelRoutes.imessage.status(principal.accountId)) : !deps.channelRoutes.chatApps.includes(app))
			throw new HttpError(503, "unavailable", app === "imessage" ? "Connect your iMessage server first." : `${CHAT_APPS[app]} is not set up here.`);
		return inAccount(deps, principal, async (sql) => linkCode(sql, principal.accountId, app, botId ? await ownedBot(sql, botId) : undefined));
	},
	connectIMessage: async (deps, principal, { url, password }) => {
		try {
			const connected = await deps.channelRoutes.imessage.connect(principal.accountId, { url, password });
			await inAccount(deps, principal, (sql) => recordSecurityEvent(sql, principal.accountId, { kind: "app", text: `Connected your iMessage server at ${new URL(url).host}` }));
			return connected;
		} catch (error) {
			throw new HttpError(400, "imessage", (error instanceof Error ? error.message : String(error)).slice(0, 300));
		}
	},
	disconnectIMessage: async (deps, principal) => {
		await deps.channelRoutes.imessage.disconnect(principal.accountId);
		await inAccount(deps, principal, async (sql) => {
			await sql.query("DELETE FROM channel_links WHERE channel = 'imessage' AND account_id = $1", [principal.accountId]);
			await recordSecurityEvent(sql, principal.accountId, { kind: "app", text: "Disconnected your iMessage server" });
		});
		return { ok: true };
	},
	createTelegramCode: async (deps, principal, { botId }) =>
		inAccount(deps, principal, async (sql) => linkCode(sql, principal.accountId, "telegram", botId ? await ownedBot(sql, botId) : undefined)),
	createSlackChannelCode: async (deps, principal, { botId }) =>
		inAccount(deps, principal, async (sql) => linkCode(sql, principal.accountId, "slack", botId ? await ownedBot(sql, botId) : undefined)),
	slackInstall: async (deps, principal) => {
		const installUrl = deps.channelRoutes.slackInstallUrl;
		if (!installUrl) throw new HttpError(503, "unavailable", "Slack is not set up");
		return { url: await installUrl(principal.accountId) };
	},
	linkSlackDms: async (deps, principal, { botId }) =>
		inAccount(deps, principal, async (sql) => linkSlackDms(sql, principal.accountId, botId ? await ownedBot(sql, botId) : undefined)),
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
