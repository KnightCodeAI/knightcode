// Channel settings from the variables the composition roots read (bots-api and bots-worker share them), and the
// channels they open. TELEGRAM_BOT_TOKEN with TELEGRAM_WEBHOOK_SECRET turns Telegram on; SLACK_CLIENT_ID,
// SLACK_CLIENT_SECRET and SLACK_SIGNING_SECRET the Slack app; MAIL_PROVIDER=cloudflare (the default; the only one
// built so far) with CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_EMAIL_API_TOKEN outbound mail; INBOUND_MAIL_SECRET the forwarding Worker's deliveries to /hooks/email.
// MAIL_DOMAIN names the bots' mail domain (node-runtime.md 7.1). DISCORD_BOT_TOKEN turns Discord on; WHATSAPP_ACCESS_TOKEN,
// WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_APP_SECRET and WHATSAPP_VERIFY_TOKEN WhatsApp; TEAMS_APP_ID and TEAMS_APP_PASSWORD
// (TEAMS_TENANT_ID for a single-tenant app) Microsoft Teams; GOOGLE_CHAT_AUDIENCE (the project number) and
// GOOGLE_CHAT_SERVICE_ACCOUNT (the key file's JSON) Google Chat. iMessage is each owner's own server, set in Settings. TELEGRAM_API_URL, SLACK_API_URL, SLACK_OAUTH_URL and
// CLOUDFLARE_EMAIL_API_URL point at emulators in tests and development. A channel not set up answers "not set up".
import {
	type ChannelId,
	type ChannelSender,
	type ChannelSenders,
	type ChatAppId,
	notSetUp,
	speakerLine,
} from "@knightcode/bots-core/channels";
import { SettingsStore } from "@knightcode/bots-core/bots";
import { DEFAULT_MAIL_DOMAIN, emailSender, type MailConfig } from "@knightcode/bots-core/mail";
import { accountCredentials } from "@knightcode/bots-core/vault";
import type { Database, MailSender } from "@knightcode/bots-ports";
import { apiSender } from "./api.ts";
import { cloudflareMail } from "../providers/email/cloudflare/index.ts";
import { type Slack, slack, type SlackConfig } from "../providers/messaging/slack/index.ts";
import { type Telegram, telegram, type TelegramConfig } from "../providers/messaging/telegram/index.ts";
import { type Discord, discord, type DiscordConfig } from "../providers/messaging/discord/index.ts";
import { type GoogleChat, googleChat, type GoogleChatConfig } from "../providers/messaging/googlechat/index.ts";
import { type IMessage, imessage } from "../providers/messaging/imessage/index.ts";
import { type Teams, teams, type TeamsConfig } from "../providers/messaging/teams/index.ts";
import { type WhatsApp, whatsapp, type WhatsAppConfig } from "../providers/messaging/whatsapp/index.ts";

/** How the channels reach the outside. */
export interface ChannelSettings {
	mailDomain: string;
	/** Outbound mail; without it a bot's mail is not sent. */
	mail?: MailSender;
	/** Signs the forwarding Worker's deliveries; without it /hooks/email refuses every request. */
	inboundMailSecret?: string;
	telegram?: TelegramConfig;
	slack: Pick<SlackConfig, "clientId" | "clientSecret" | "signingSecret" | "apiUrl" | "oauthUrl">;
	discord?: DiscordConfig;
	whatsapp?: WhatsAppConfig;
	teams?: TeamsConfig;
	googleChat?: GoogleChatConfig;
}

/** The channels' settings from `env`. */
export function channelSettingsFrom(env: Readonly<Record<string, string | undefined>>): ChannelSettings {
	const value = (name: string) => env[name]?.trim() || undefined;
	const telegramToken = value("TELEGRAM_BOT_TOKEN");
	const telegramSecret = value("TELEGRAM_WEBHOOK_SECRET");
	const provider = value("MAIL_PROVIDER") ?? "cloudflare";
	if (provider !== "cloudflare") throw new Error(`MAIL_PROVIDER=${provider} is not built yet; use cloudflare`);
	const mailAccount = value("CLOUDFLARE_ACCOUNT_ID");
	const mailToken = value("CLOUDFLARE_EMAIL_API_TOKEN");
	const mailApi = value("CLOUDFLARE_EMAIL_API_URL");
	const defined = <T extends object>(fields: T) =>
		Object.fromEntries(Object.entries(fields).filter(([, field]) => field !== undefined)) as T;
	return {
		mailDomain: value("MAIL_DOMAIN")?.toLowerCase() ?? DEFAULT_MAIL_DOMAIN,
		...(mailAccount && mailToken
			? {
					mail: cloudflareMail({
						accountId: mailAccount,
						apiToken: mailToken,
						...(mailApi ? { apiUrl: mailApi } : {}),
					}),
				}
			: {}),
		...defined({ inboundMailSecret: value("INBOUND_MAIL_SECRET") }),
		// Both or neither: a token without the webhook's secret would accept anyone's updates.
		...(telegramToken && telegramSecret
			? {
					telegram: {
						token: telegramToken,
						webhookSecret: telegramSecret,
						...defined({ apiUrl: value("TELEGRAM_API_URL") }),
					},
				}
			: {}),
		...chatAppSettings(value),
		slack: defined({
			clientId: value("SLACK_CLIENT_ID"),
			clientSecret: value("SLACK_CLIENT_SECRET"),
			signingSecret: value("SLACK_SIGNING_SECRET"),
			apiUrl: value("SLACK_API_URL"),
			oauthUrl: value("SLACK_OAUTH_URL"),
		}),
	};
}

/** The chat apps linked by a code, from `env`: each only when all it needs is set. */
function chatAppSettings(
	value: (name: string) => string | undefined,
): Pick<ChannelSettings, "discord" | "whatsapp" | "teams" | "googleChat"> {
	const out: Pick<ChannelSettings, "discord" | "whatsapp" | "teams" | "googleChat"> = {};
	const optional = (fields: Record<string, string | undefined>) =>
		Object.fromEntries(Object.entries(fields).filter(([, field]) => field !== undefined)) as Record<string, string>;
	const discordToken = value("DISCORD_BOT_TOKEN");
	if (discordToken)
		out.discord = {
			token: discordToken,
			...optional({ apiUrl: value("DISCORD_API_URL"), gatewayUrl: value("DISCORD_GATEWAY_URL") }),
		};
	const wa = ["WHATSAPP_ACCESS_TOKEN", "WHATSAPP_PHONE_NUMBER_ID", "WHATSAPP_APP_SECRET", "WHATSAPP_VERIFY_TOKEN"].map(
		value,
	);
	if (wa.every(Boolean))
		out.whatsapp = {
			accessToken: wa[0]!,
			phoneNumberId: wa[1]!,
			appSecret: wa[2]!,
			verifyToken: wa[3]!,
			...optional({ apiUrl: value("WHATSAPP_API_URL") }),
		};
	const teamsId = value("TEAMS_APP_ID");
	const teamsPassword = value("TEAMS_APP_PASSWORD");
	if (teamsId && teamsPassword)
		out.teams = {
			appId: teamsId,
			appPassword: teamsPassword,
			...optional({
				tenantId: value("TEAMS_TENANT_ID"),
				openIdUrl: value("TEAMS_OPENID_URL"),
				tokenUrl: value("TEAMS_TOKEN_URL"),
			}),
		};
	const audience = value("GOOGLE_CHAT_AUDIENCE");
	const account = value("GOOGLE_CHAT_SERVICE_ACCOUNT");
	if (audience && account) {
		const parsed = JSON.parse(account) as GoogleChatConfig["serviceAccount"];
		out.googleChat = {
			audiences: audience
				.split(",")
				.map((one) => one.trim())
				.filter(Boolean),
			serviceAccount: parsed,
			...optional({
				projectNumber: value("GOOGLE_CHAT_PROJECT_NUMBER"),
				jwksUrl: value("GOOGLE_CHAT_JWKS_URL"),
				googleJwksUrl: value("GOOGLE_CHAT_GOOGLE_JWKS_URL"),
				apiUrl: value("GOOGLE_CHAT_API_URL"),
				tokenUrl: value("GOOGLE_CHAT_TOKEN_URL"),
			}),
		};
	}
	return out;
}

/** The channels a process uses: each one's sender, the providers' own calls, and mail. */
export interface Channels {
	senders: ChannelSenders;
	telegram?: Telegram;
	slack: Slack;
	mail: MailConfig;
	inboundMailSecret?: string;
	discord?: Discord;
	whatsapp?: WhatsApp;
	teams?: Teams;
	googleChat?: GoogleChat;
	/** Every owner's own iMessage server. */
	imessage: IMessage;
	/** Tells a chat app's chat something outside a bot's thread. */
	chatNotice(channel: ChatAppId, externalChat: string, text: string): Promise<void>;
	/** The chat apps set up here, by id. */
	chatApps: ChatAppId[];
}

/** Opens the channels over `settings` for the site at `appOrigin`. */
export function openChannels(
	settings: ChannelSettings,
	edges: { database: Database; kek: CryptoKey; sessionSecret: string; appOrigin: string },
): Channels {
	const tg = settings.telegram ? telegram(settings.telegram) : undefined;
	const sl = slack({
		...settings.slack,
		sessionSecret: edges.sessionSecret,
		appOrigin: edges.appOrigin,
		// The app's bot token for the workspace, kept with the account's credentials when it was installed.
		token: async (accountId, team) =>
			(
				(await accountCredentials(edges.database, edges.kek, accountId).read(`slack:${team}`)) as
					{ key?: string } | undefined
			)?.key,
		canRename: async (accountId, team) =>
			(
				(
					(await accountCredentials(edges.database, edges.kek, accountId).read(`slack:${team}`)) as
						{ scope?: string } | undefined
				)?.scope ?? ""
			)
				.split(",")
				.includes("chat:write.customize"),
	});
	const mail: MailConfig = { database: edges.database, sender: settings.mail, domain: settings.mailDomain };
	const dc = settings.discord ? discord(settings.discord, edges.database) : undefined;
	const wa = settings.whatsapp ? whatsapp(settings.whatsapp) : undefined;
	const ms = settings.teams ? teams(settings.teams, edges.database) : undefined;
	const gc = settings.googleChat ? googleChat(settings.googleChat, edges.database) : undefined;
	const im = imessage({
		credentials: (accountId) => accountCredentials(edges.database, edges.kek, accountId),
		appOrigin: edges.appOrigin,
	});
	const apps = { discord: dc, whatsapp: wa, teams: ms, googlechat: gc, imessage: im } as const;
	const said = (channel: ChannelId, sender: ChannelSender) => speaking(edges.database, channel, sender);
	return {
		senders: {
			telegram: said("telegram", tg?.sender ?? notSetUp("Telegram is not set up")),
			slack: said("slack", sl.sender),
			email: emailSender(mail),
			api: apiSender(edges.database),
			discord: said("discord", dc?.sender ?? notSetUp("Discord is not set up")),
			whatsapp: said("whatsapp", wa?.sender ?? notSetUp("WhatsApp is not set up")),
			teams: said("teams", ms?.sender ?? notSetUp("Microsoft Teams is not set up")),
			googlechat: said("googlechat", gc?.sender ?? notSetUp("Google Chat is not set up")),
			imessage: said("imessage", im.sender),
		},
		...(dc ? { discord: dc } : {}),
		...(wa ? { whatsapp: wa } : {}),
		...(ms ? { teams: ms } : {}),
		...(gc ? { googleChat: gc } : {}),
		imessage: im,
		chatNotice: async (channel, externalChat, text) => {
			const app = apps[channel];
			if (!app) throw new Error(`${channel} is not set up`);
			await app.notice(externalChat, text);
		},
		chatApps: (Object.keys(apps) as ChatAppId[]).filter((id) => apps[id] !== undefined),
		...(tg ? { telegram: tg } : {}),
		slack: sl,
		mail,
		...(settings.inboundMailSecret ? { inboundMailSecret: settings.inboundMailSecret } : {}),
	};
}

/**
 * A chat app's sender that says which bot is speaking in a chat shared by the account's bots: Slack gets the bot's
 * name to post under, every other app has the message lead with it. A chat pinned to one bot is sent as it is.
 */
function speaking(database: Database, channel: ChannelId, sender: ChannelSender): ChannelSender {
	return {
		async send(link, message) {
			if (!link.routed || !link.botId) return sender.send(link, message);
			const name = await database
				.account(link.accountId, async (sql) => (await new SettingsStore(sql, link.accountId, link.botId).read()).name)
				.catch(() => undefined);
			if (!name) return sender.send(link, message);
			return sender.send(
				link,
				channel === "slack" ? { ...message, speaker: name } : { ...message, text: speakerLine(name, message.text) },
			);
		},
	};
}
