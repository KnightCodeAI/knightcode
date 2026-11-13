// "Connect to KnightCode Bots" (spec section 4): for each provider the user picks, run that provider's own sign-in
// again into an in-memory credential sink, upload the result against a one-time enrollment the cloud issued for that
// account and provider, and drop the sink. The desktop's local credential store is never read for tokens and never
// written: only API keys are copied as they are. A provider that fails midway leaves the others connected.
import type { AuthInteraction, Credential, CredentialStore } from "@knightcode/ai";
import { InMemoryCredentialStore } from "@knightcode/ai/auth/credential-store";

export type ProviderKind = "oauth" | "api_key";

const SIGN_IN_TIMEOUT_MS = 5 * 60_000;

export interface ConnectDeps {
	/** A provider login that writes only to `sink` (the app passes `builtinModels({ credentials: sink }).login`). */
	login(sink: CredentialStore, providerId: string): Promise<Credential>;
	/** A one-time enrollment from the cloud for this provider (ten minutes, one use). */
	enroll(providerId: string): Promise<{ token: string }>;
	/** Hands the credential to the cloud against the enrollment. */
	upload(token: string, credential: Credential): Promise<void>;
	/** The locally saved API key for a provider, if any: API keys are copied as they are. */
	localApiKey(providerId: string): Promise<string | undefined>;
}

export type ConnectResult = { provider: string; status: "connected" | "failed"; error?: string };

/**
 * A provider sign-in with no dialog of its own: everything happens in the browser. Each flow lists its browser method
 * first, and a pasted-code fallback just waits behind the browser's callback until the flow ends.
 */
export function browserInteraction(input: {
	open(url: string): void;
	/** Shows a device code the user types into the provider's page. */
	showCode(code: string): void;
	signal?: AbortSignal;
}): AuthInteraction {
	const signal = input.signal ?? AbortSignal.timeout(SIGN_IN_TIMEOUT_MS);
	return {
		signal,
		notify(event) {
			if (event.type === "auth_url") input.open(event.url);
			if (event.type === "device_code") {
				input.showCode(event.userCode);
				input.open(event.verificationUri);
			}
		},
		prompt(prompt) {
			if (prompt.type === "select") return Promise.resolve(prompt.options[0]?.id ?? "");
			// ponytail: blank is GitHub Copilot's github.com; a GitHub Enterprise domain would need a real prompt.
			if (prompt.type === "text") return Promise.resolve("");
			if (prompt.type === "secret") return Promise.reject(new Error(`"${prompt.message}" cannot be answered here`));
			return new Promise((_, reject) => {
				for (const source of [prompt.signal, signal]) {
					source?.addEventListener("abort", () => reject(source.reason), { once: true });
				}
			});
		},
	};
}

/** Connects each provider in turn; one failing does not stop the others. */
export async function connectProviders(
	providers: { id: string; kind: ProviderKind }[],
	deps: ConnectDeps,
): Promise<ConnectResult[]> {
	const results: ConnectResult[] = [];
	for (const provider of providers) {
		try {
			let credential: Credential;
			if (provider.kind === "api_key") {
				const key = await deps.localApiKey(provider.id);
				if (!key) throw new Error("no API key saved on this computer");
				credential = { type: "api_key", key } as Credential;
			} else {
				// A fresh login into a sink nobody else sees; dropped when this block ends.
				const sink = new InMemoryCredentialStore();
				credential = await deps.login(sink, provider.id);
			}
			const { token } = await deps.enroll(provider.id);
			await deps.upload(token, credential);
			results.push({ provider: provider.id, status: "connected" });
		} catch (error) {
			results.push({
				provider: provider.id,
				status: "failed",
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	return results;
}
