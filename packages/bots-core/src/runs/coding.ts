// Coding runs' settings and sign-ins (spec section 12): the model coding runs use (chosen in Settings > Coding, else
// each bot's own), which providers the account signed in to with a subscription, and a run's sign-in: the stored
// credential with at least ten minutes left, refreshed here first when it has less, and without its refresh token,
// which never leaves the server. Refreshing runs under the credential store's lock, so any number of runs (and the bots
// themselves) share one sign-in with one refresh. Copied from the Worker's user object (codingSignIn, codingCredential,
// codingModel, the signed-in part of codingSettings, setCodingModel); its edges changed to the account's documents and
// its credential store.
import type { CredentialStore } from "@knightcode/ai";
import { refreshStoredOAuthCredential } from "@knightcode/ai/auth/resolve";
import { builtinProviders } from "@knightcode/ai/providers/all";
import type { Sql } from "@knightcode/bots-ports";
import { readDoc, writeDoc } from "../account/docs.ts";

export type CodingModel = { provider: string; modelId: string; thinking?: string };

/** A run's sign-in has at least this long left when it is handed over. */
const CODING_TOKEN_MIN_MS = 10 * 60_000;

/** How the account is connected to `providerId`: a sign-in ("oauth"), an API key, or not at all. */
export async function codingSignIn(
	credentials: CredentialStore,
	providerId: string,
): Promise<"oauth" | "api_key" | undefined> {
	const stored = await credentials.read(providerId);
	if (stored?.type !== "oauth") return stored?.type;
	return builtinProviders().some((provider) => provider.id === providerId && provider.auth.oauth) ? "oauth" : undefined;
}

/** Providers the account signed in to with a subscription: the ones a coding run can use. */
export async function signedInProviders(credentials: CredentialStore): Promise<string[]> {
	return (await credentials.list())
		.filter(
			(item) =>
				item.type === "oauth" &&
				builtinProviders().some((provider) => provider.id === item.providerId && provider.auth.oauth),
		)
		.map((item) => item.providerId);
}

/**
 * A sign-in for a coding run: refreshed first when it has under ten minutes left, and returned without its refresh
 * token. Throws when the account is not signed in to `providerId`.
 */
export async function codingCredential(
	credentials: CredentialStore,
	providerId: string,
): Promise<Record<string, unknown>> {
	const oauth = builtinProviders().find((provider) => provider.id === providerId)?.auth.oauth;
	let credential = await credentials.read(providerId);
	if (!oauth || credential?.type !== "oauth")
		throw new Error(`${providerId} is not a provider this account signed in to`);
	const soon = (stored: { expires: number }) => Date.now() + CODING_TOKEN_MIN_MS >= stored.expires;
	if (soon(credential)) {
		credential = await refreshStoredOAuthCredential(credentials, providerId, oauth, soon, AbortSignal.timeout(30_000));
		if (credential?.type !== "oauth") throw new Error(`${providerId} was signed out`);
	}
	const { refresh: _refresh, ...rest } = credential;
	return rest;
}

/** The model coding runs use, when the owner chose one. */
export async function codingModel(sql: Sql, accountId: string): Promise<CodingModel | undefined> {
	return (await readDoc<CodingModel | null>(sql, accountId, "coding-model", () => null)) ?? undefined;
}

/** Sets or clears the coding model; the caller checked it is a signed-in provider's model the account has. */
export async function setCodingModel(sql: Sql, accountId: string, model: CodingModel | null): Promise<void> {
	if (!model) {
		await sql.query("DELETE FROM account_docs WHERE key = 'coding-model'");
		return;
	}
	await writeDoc(sql, accountId, "coding-model", {
		provider: model.provider,
		modelId: model.modelId,
		...(model.thinking ? { thinking: model.thinking } : {}),
	});
}
