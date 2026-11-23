// Connecting the account's model providers (spec section 4): an API key from the website, a sign-in the desktop app ran
// and hands over with an enrollment token, and a default model filled from the first connected provider that has a
// listed one. Each connect is a security event and ticks the getting-started step. Copied from UserObject's
// connectApiKey, completeEnrollmentFor, beginSignIn and fillDefaultModel; its edges changed from the object to the
// account's Postgres scope and credential store.
import type { Credential, CredentialStore } from "@knightcode/ai";
import { defaultModelPerProvider } from "@knightcode/ai/default-models";
import type { Account, ProviderConnection } from "@knightcode/bots-protocol";
import type { Database } from "@knightcode/bots-ports";
import { markOnboarding } from "../account/account.ts";
import { recordSecurityEvent } from "../account/audit.ts";
import { AccountState } from "../account/state.ts";
import { accountModels, listProviders, type ModelsConfig } from "../bots/models.ts";
import type { AccountCredentials } from "./credentials.ts";
import { spendEnrollment } from "./enrollment.ts";
import { ProviderError } from "./provider-fields.ts";

/** What connecting a provider runs on. */
export interface ProviderAccess {
	database: Database;
	models: ModelsConfig;
	credentials: AccountCredentials;
	accountId: string;
}

/**
 * Stores `provider`'s API key (with the settings it needs) and fills the default model when the account has none. Only
 * a listed provider that takes a key: anything else would show as a connection that no model uses.
 */
export async function connectApiKey(
	access: ProviderAccess,
	provider: string,
	key: string,
	env?: Record<string, string>,
): Promise<ProviderConnection> {
	const known = (await listProviders(access.models, access.credentials)).find(
		(candidate) => candidate.provider === provider,
	);
	if (!known) throw new ProviderError(404, "unknown_provider", `There is no provider ${provider}`);
	if (known.kind !== "api_key")
		throw new ProviderError(400, "sign_in_only", `${known.name} connects with a sign-in, not an API key`);
	await access.credentials.modify(
		provider,
		async () => ({ type: "api_key", key, ...(env ? { env } : {}) }) as Credential,
	);
	await connected(access, provider, `Connected ${provider} with an API key`);
	return { ...known, status: "connected" };
}

/**
 * Stores the credential a fresh desktop sign-in produced, if the token is good, unused and for this provider;
 * undefined otherwise (the client starts again).
 */
export async function completeEnrollment(
	access: ProviderAccess,
	provider: string,
	token: string,
	credential: Credential,
): Promise<ProviderConnection | undefined> {
	const enrolled = await access.database.account(access.accountId, (sql) => spendEnrollment(sql, token));
	if (!enrolled || enrolled !== provider) return undefined;
	await access.credentials.modify(provider, async () => credential);
	await connected(access, provider, `Signed in to ${provider} from the desktop app`);
	return (await listProviders(access.models, access.credentials)).find((candidate) => candidate.provider === provider);
}

/** A website sign-in finished: the login already stored the credential. */
export async function signedInToProvider(access: ProviderAccess, provider: string): Promise<void> {
	await connected(access, provider, `Signed in to ${provider}`);
}

/**
 * Without an account default, takes the first of `providers` (default: connected ones, newest first) whose listed
 * default model it can use. Providers without a listed default never get a guess; the user picks.
 */
export async function fillDefaultModel(
	access: ProviderAccess,
	providers?: readonly string[],
): Promise<Account["defaultModel"]> {
	const current = await access.database.account(
		access.accountId,
		async (sql) => (await new AccountState(sql, access.accountId).profile()).defaultModel,
	);
	if (current) return current;
	const candidates = providers ?? (await access.credentials.newestFirst());
	// A failed lookup (a sign-in that cannot refresh) leaves the default unset; it never fails the connect.
	const available = await accountModels(access.models, access.credentials)
		.getAvailable()
		.catch(() => []);
	for (const provider of candidates) {
		const modelId = defaultModelPerProvider[provider as keyof typeof defaultModelPerProvider];
		if (!modelId || !available.some((model) => model.provider === provider && model.id === modelId)) continue;
		await access.database.account(access.accountId, (sql) =>
			new AccountState(sql, access.accountId).updateProfile({ defaultModel: { provider, modelId } }),
		);
		return { provider, modelId };
	}
	return undefined;
}

/** Whether `provider` has usable auth, refreshing an expired OAuth token (once, however many ask at a time). */
export async function resolveAuth(
	models: ModelsConfig,
	credentials: CredentialStore,
	provider: string,
): Promise<boolean> {
	return (await accountModels(models, credentials).getAuth(provider)) !== undefined;
}

async function connected(access: ProviderAccess, provider: string, text: string): Promise<void> {
	await access.database.account(access.accountId, async (sql) => {
		await recordSecurityEvent(sql, access.accountId, { kind: "provider", text });
		await markOnboarding(sql, access.accountId, "providers");
	});
	await fillDefaultModel(access, [provider]);
}
