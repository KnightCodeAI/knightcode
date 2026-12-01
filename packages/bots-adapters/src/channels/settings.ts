// Channel settings from the variables the composition roots read (bots-api and bots-worker share them), and the
// channels they open. TELEGRAM_BOT_TOKEN with TELEGRAM_WEBHOOK_SECRET turns Telegram on; SLACK_CLIENT_ID,
// SLACK_CLIENT_SECRET and SLACK_SIGNING_SECRET the Slack app; MAIL_PROVIDER=cloudflare (the default; the only one
// built so far) with CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_EMAIL_API_TOKEN outbound mail; INBOUND_MAIL_SECRET the forwarding Worker's deliveries to /hooks/email.
// MAIL_DOMAIN names the bots' mail domain (node-runtime.md 7.1). TELEGRAM_API_URL, SLACK_API_URL, SLACK_OAUTH_URL and
// CLOUDFLARE_EMAIL_API_URL point at emulators in tests and development. A channel not set up answers "not set up".
import { type ChannelSenders, notSetUp } from "@knightcode/bots-core/channels";
import { DEFAULT_MAIL_DOMAIN, emailSender, type MailConfig } from "@knightcode/bots-core/mail";
import { accountCredentials } from "@knightcode/bots-core/vault";
import type { Database, MailSender } from "@knightcode/bots-ports";
import { apiSender } from "./api.ts";
import { cloudflareMail } from "../providers/email/cloudflare/index.ts";
import { type Slack, slack, type SlackConfig } from "../providers/messaging/slack/index.ts";
import { type Telegram, telegram, type TelegramConfig } from "../providers/messaging/telegram/index.ts";

/** How the channels reach the outside. */
export interface ChannelSettings {
	mailDomain: string;
	/** Outbound mail; without it a bot's mail is not sent. */
	mail?: MailSender;
	/** Signs the forwarding Worker's deliveries; without it /hooks/email refuses every request. */
	inboundMailSecret?: string;
	telegram?: TelegramConfig;
	slack: Pick<SlackConfig, "clientId" | "clientSecret" | "signingSecret" | "apiUrl" | "oauthUrl">;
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
		slack: defined({
			clientId: value("SLACK_CLIENT_ID"),
			clientSecret: value("SLACK_CLIENT_SECRET"),
			signingSecret: value("SLACK_SIGNING_SECRET"),
			apiUrl: value("SLACK_API_URL"),
			oauthUrl: value("SLACK_OAUTH_URL"),
		}),
	};
}

/** The channels a process uses: each one's sender, the providers' own calls, and mail. */
export interface Channels {
	senders: ChannelSenders;
	telegram?: Telegram;
	slack: Slack;
	mail: MailConfig;
	inboundMailSecret?: string;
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
	});
	const mail: MailConfig = { database: edges.database, sender: settings.mail, domain: settings.mailDomain };
	return {
		senders: {
			telegram: tg?.sender ?? notSetUp("Telegram is not set up"),
			slack: sl.sender,
			email: emailSender(mail),
			api: apiSender(edges.database),
		},
		...(tg ? { telegram: tg } : {}),
		slack: sl,
		mail,
		...(settings.inboundMailSecret ? { inboundMailSecret: settings.inboundMailSecret } : {}),
	};
}
