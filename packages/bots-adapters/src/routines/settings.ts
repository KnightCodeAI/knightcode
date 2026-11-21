// Routine event settings from the variables the composition roots read: GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY and
// GITHUB_APP_WEBHOOK_SECRET turn the GitHub App on (its events, and the bot's comments posted as the app); the API is
// the emulator's in development (EMULATE_GITHUB_URL). COMPOSIO_WEBHOOK_SECRET checks the integration provider's event
// deliveries. Slack's signing secret is the channels' (SLACK_SIGNING_SECRET).
import type { GithubAppConfig } from "../providers/source-control/github/index.ts";

/** How routine events reach the bots. */
export interface EventSettings {
	githubApp?: GithubAppConfig;
	appEventsSecret?: string;
}

/** The routine event settings from `env`. */
export function eventSettingsFrom(env: Readonly<Record<string, string | undefined>>): EventSettings {
	const value = (name: string) => env[name]?.trim() || undefined;
	const appId = value("GITHUB_APP_ID");
	const privateKey = value("GITHUB_APP_PRIVATE_KEY");
	const webhookSecret = value("GITHUB_APP_WEBHOOK_SECRET");
	const apiUrl = value("EMULATE_GITHUB_URL");
	const appEventsSecret = value("COMPOSIO_WEBHOOK_SECRET");
	return {
		...(appId && privateKey
			? { githubApp: { appId, privateKey, ...(webhookSecret ? { webhookSecret } : {}), ...(apiUrl ? { apiUrl } : {}) } }
			: {}),
		...(appEventsSecret ? { appEventsSecret } : {}),
	};
}
