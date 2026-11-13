// What a provider needs beside its API key. They are stored with the key and reach the provider as its env values.
import type { ProviderField } from "@knightcode/bots-protocol";
import { HttpError } from "../api/http.ts";

const ACCOUNT: ProviderField = { name: "CLOUDFLARE_ACCOUNT_ID", label: "Account ID" };

const FIELDS: Record<string, ProviderField[]> = {
	azure: [{ name: "AZURE_OPENAI_BASE_URL", label: "Endpoint URL" }],
	"cloudflare-workers-ai": [ACCOUNT],
	"cloudflare-ai-gateway": [ACCOUNT, { name: "CLOUDFLARE_GATEWAY_ID", label: "Gateway ID" }],
	"amazon-bedrock": [{ name: "AWS_REGION", label: "Region", optional: true }],
};

export const providerFields = (provider: string): ProviderField[] | undefined => FIELDS[provider];

const isHttps = (value: string) => {
	try {
		return new URL(value).protocol === "https:";
	} catch {
		return false;
	}
};

/** The settings to store with `provider`'s key: only its own, all it requires, each in a shape it can use. */
export function checkedFields(provider: string, settings: Record<string, string> = {}): Record<string, string> | undefined {
	const fields = FIELDS[provider] ?? [];
	const unknown = Object.keys(settings).find((name) => !fields.some((field) => field.name === name));
	if (unknown) throw new HttpError(400, "invalid_field", `${provider} has no setting ${unknown}`);
	const checked: Record<string, string> = {};
	for (const field of fields) {
		const value = settings[field.name]?.trim();
		if (!value) {
			if (!field.optional) throw new HttpError(400, "invalid_field", `${field.label} is required`);
			continue;
		}
		// The endpoint receives the user's key; the rest end up inside URLs.
		const valid = field.name === "AZURE_OPENAI_BASE_URL" ? isHttps(value) : /^[\w.-]+$/.test(value);
		if (!valid) throw new HttpError(400, "invalid_field", `${field.label} is not valid`);
		checked[field.name] = value;
	}
	return Object.keys(checked).length > 0 ? checked : undefined;
}
