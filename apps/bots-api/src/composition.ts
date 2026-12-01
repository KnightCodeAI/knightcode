// The one place bots-api reads the environment and picks its providers. Everything else receives what it needs from
// here (the import-boundary check holds every other file to it).
import {
	databasePackageDir,
	databaseUrls,
	type Fanout,
	loginIsBound,
	migrationFolders,
	openDatabase,
	openFanout,
	type Database,
	UNBOUND_LOGIN_WARNING,
} from "@knightcode/bots-db";
import { openJobAdder, type JobAdder } from "@knightcode/bots-adapters/providers/jobs/graphile";
import { plaidFrom } from "@knightcode/bots-adapters/providers/finance/plaid";
import { type StripeSettings, stripeSettingsFrom } from "@knightcode/bots-adapters/providers/payment-wallet/stripe";
import type { BankData } from "@knightcode/bots-core/payments";
import {
	type ChannelSettings,
	channelSettingsFrom,
	type BotMeetingsConfig,
	meetingSettingsFrom,
	type ComputerSettings,
	computerSettingsFrom,
	type ConnectorSettings,
	connectorSettingsFrom,
	type EventSettings,
	eventSettingsFrom,
	objectStorageFrom,
	type PushKeys,
	pushKeysFrom,
} from "@knightcode/bots-adapters";
import type { OAuthConfig, Signups } from "@knightcode/bots-core/auth";
import { type ModelsConfig, modelsConfigFrom } from "@knightcode/bots-core/bots";
import { devVaultOrigins, importKek } from "@knightcode/bots-core/vault";
import type { ObjectStorage } from "@knightcode/bots-ports";
import type { WriteAdapter } from "@knightcode/bots-core/actions";
import type { ComputerProvider } from "@knightcode/bots-core/computers";

/** What the API server runs on. */
export interface ApiComposition {
	port: number;
	database: Database;
	fanout: Fanout;
	jobs: JobAdder;
	/** The migration folders the database must have applied before `/readyz` passes. */
	expectedMigrations: string[];
	/** Signs sessions, tickets and email codes. */
	sessionSecret: string;
	appOrigin: string;
	/** The desktop renderer's origin (DESKTOP_ORIGIN): its API calls with a ticket are answered with CORS. */
	desktopOrigin: string;
	oauth: OAuthConfig;
	models: ModelsConfig;
	/** File bodies and computer saves (S3_*). */
	storage: ObjectStorage;
	/** The key-encryption key (ENCRYPTION_KEY) that wraps each account's data key. */
	kek: CryptoKey;
	/** Adapters that deliver outward actions, by tool, in place of the built-in ones (tests). */
	adapters?: ReadonlyMap<string, WriteAdapter>;
	/** Connectors (spec section 9): the integration provider, the hosts that may be private, the panels' origin. */
	connectors: ConnectorSettings;
	/** Chat apps and mail (spec section 10): Telegram, Slack, the mail provider and domain, the inbound mail secret. */
	channels: ChannelSettings;
	/** Routine events: the GitHub App and the integration provider's event secret. */
	events: EventSettings;
	/** Web Push's VAPID keys (VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT); undefined when it is not set up. */
	push?: PushKeys;
	/** The computers (COMPUTER_PROVIDER, E2B_*). */
	computers: ComputerSettings;
	/** Tests only: the computers' provider in place of the one the settings pick. */
	computerProvider?: (computer: string) => ComputerProvider;
	/** Billing and payments (STRIPE_*, PAYMENTS_COUNTRIES) and bank data (PLAID_*, absent when not set up). */
	payments: { stripe: StripeSettings; bank?: BankData };
	/** `/__dev/*`: BOTS_DEV_SEED=1, development and browser tests only. */
	devRoutes: boolean;
	/** Development only (BOTS_DEV_SEED=1, BOTS_DEV_VAULT_ORIGINS): local origins a vault credential may name. */
	devVaultOrigins: readonly string[];
	/** The built web app, when this process serves it (BOTS_WEB_ROOT). */
	webRoot?: string;
	/** Web search's key (EXA_API_KEY); without it search is keyless and rate limited. */
	searchKey?: string;
	/** Meetings: the meeting-bot service (RECALL_*) and where recordings are transcribed. */
	meetings?: BotMeetingsConfig;
	close(): Promise<void>;
}

/** Builds the API's dependencies from `env` (`process.env` in main). */
export async function composeApi(env: Readonly<Record<string, string | undefined>>): Promise<ApiComposition> {
	const urls = databaseUrls(env);
	const sessionSecret = env.SESSION_SECRET?.trim();
	if (!sessionSecret) throw new Error("SESSION_SECRET is not set");
	const encryptionKey = env.ENCRYPTION_KEY?.trim();
	if (!encryptionKey) throw new Error("ENCRYPTION_KEY is not set (32 random bytes, base64)");
	const kek = await importKek(encryptionKey);
	const storage = objectStorageFrom(env);
	const database = openDatabase(urls.url, { applicationName: "bots-api", poolMax: positive(env.DB_POOL_MAX) ?? 8 });
	// Checked once at start: a database not migrated yet is reported by /readyz, not here.
	if (!(await loginIsBound(database.pool).catch(() => true))) console.warn(`WARNING: ${UNBOUND_LOGIN_WARNING}`);
	const fanout = await openFanout({ connectionString: urls.url });
	const jobs = await openJobAdder(urls.url);
	const appOrigin = env.APP_ORIGIN?.trim() || "https://bots.knightcode.dev";
	return {
		port: positive(env.PORT) ?? 8080,
		database,
		fanout,
		jobs,
		expectedMigrations: migrationFolders(databasePackageDir(env)),
		sessionSecret,
		appOrigin,
		desktopOrigin: env.DESKTOP_ORIGIN?.trim() || "app://desktop",
		oauth: oauthConfig(env),
		connectors: connectorSettingsFrom(env, appOrigin),
		channels: channelSettingsFrom(env),
		meetings: meetingSettingsFrom(env),
		events: eventSettingsFrom(env),
		...(pushKeysFrom(env) ? { push: pushKeysFrom(env)! } : {}),
		computers: computerSettingsFrom(env),
		payments: { stripe: stripeSettingsFrom(env), ...(plaidFrom(env) ? { bank: plaidFrom(env)! } : {}) },
		models: modelsConfigFrom(env),
		storage,
		kek,
		devRoutes: env.BOTS_DEV_SEED === "1",
		devVaultOrigins: devVaultOrigins(env),
		...(env.BOTS_WEB_ROOT?.trim() ? { webRoot: env.BOTS_WEB_ROOT.trim() } : {}),
		...(env.EXA_API_KEY?.trim() ? { searchKey: env.EXA_API_KEY.trim() } : {}),
		async close() {
			await jobs.close();
			await fanout.close();
			await database.close();
		},
	};
}

/** SIGNUPS: open (the default) or closed, where only OWNER_EMAIL makes a new account. Anything else stops the start. */
function signupsFrom(env: Readonly<Record<string, string | undefined>>): Signups {
	const mode = env.SIGNUPS?.trim() || "open";
	if (mode === "open") return { open: true };
	if (mode !== "closed") throw new Error(`SIGNUPS must be open or closed, not "${mode}"`);
	const ownerEmail = env.OWNER_EMAIL?.trim().toLowerCase();
	if (!ownerEmail) console.warn("WARNING: SIGNUPS=closed without OWNER_EMAIL: no new account can be made.");
	return { open: false, ...(ownerEmail ? { ownerEmail } : {}) };
}

/** The OAuth apps, and in tests the emulators. */
function oauthConfig(env: Readonly<Record<string, string | undefined>>): OAuthConfig {
	return {
		appOrigin: env.APP_ORIGIN?.trim() || "https://bots.knightcode.dev",
		signups: signupsFrom(env),
		github: { clientId: env.GITHUB_CLIENT_ID ?? "", clientSecret: env.GITHUB_CLIENT_SECRET ?? "" },
		google: { clientId: env.GOOGLE_CLIENT_ID ?? "", clientSecret: env.GOOGLE_CLIENT_SECRET ?? "" },
		...(env.EMULATE_GITHUB_URL ? { emulateGithubUrl: env.EMULATE_GITHUB_URL } : {}),
		...(env.EMULATE_GOOGLE_URL ? { emulateGoogleUrl: env.EMULATE_GOOGLE_URL } : {}),
	};
}


function positive(value: string | undefined): number | undefined {
	if (value === undefined || value.trim() === "") return undefined;
	const number = Number(value);
	if (!Number.isInteger(number) || number <= 0) throw new Error(`expected a positive whole number, got "${value}"`);
	return number;
}
