// What a provider needs beside its API key. They are stored with the key and reach the provider as its env values.
// Copied from the Worker's user/provider-fields.ts; a refusal is a `ProviderError`, which bots-api maps to HTTP.
import type { ProviderField } from "@knightcode/bots-protocol";

const ACCOUNT: ProviderField = { name: "CLOUDFLARE_ACCOUNT_ID", label: "Account ID" };

const FIELDS: Record<string, ProviderField[]> = {
	azure: [{ name: "AZURE_OPENAI_BASE_URL", label: "Endpoint URL" }],
	"cloudflare-workers-ai": [ACCOUNT],
	"cloudflare-ai-gateway": [ACCOUNT, { name: "CLOUDFLARE_GATEWAY_ID", label: "Gateway ID" }],
	"amazon-bedrock": [{ name: "AWS_REGION", label: "Region", optional: true }],
};

/** A refusal about a provider the client can act on, with the HTTP status and code bots-api answers it with. */
export class ProviderError extends Error {
	override readonly name = "ProviderError";
	readonly status: number;
	readonly code: string;

	constructor(status: number, code: string, message: string) {
		super(message);
		this.status = status;
		this.code = code;
	}
}

export const providerFields = (provider: string): ProviderField[] | undefined => FIELDS[provider];

const isHttps = (value: string) => {
	try {
		return new URL(value).protocol === "https:";
	} catch {
		return false;
	}
};

/** The settings to store with `provider`'s key: only its own, all it requires, each in a shape it can use. */
export function checkedFields(
	provider: string,
	settings: Record<string, string> = {},
): Record<string, string> | undefined {
	const fields = FIELDS[provider] ?? [];
	const unknown = Object.keys(settings).find((name) => !fields.some((field) => field.name === name));
	if (unknown) throw new ProviderError(400, "invalid_field", `${provider} has no setting ${unknown}`);
	const checked: Record<string, string> = {};
	for (const field of fields) {
		const value = settings[field.name]?.trim();
		if (!value) {
			if (!field.optional) throw new ProviderError(400, "invalid_field", `${field.label} is required`);
			continue;
		}
		// The endpoint receives the user's key; the rest end up inside URLs.
		const valid = field.name === "AZURE_OPENAI_BASE_URL" ? isHttps(value) : /^[\w.-]+$/.test(value);
		if (!valid) throw new ProviderError(400, "invalid_field", `${field.label} is not valid`);
		checked[field.name] = value;
	}
	return Object.keys(checked).length > 0 ? checked : undefined;
}
