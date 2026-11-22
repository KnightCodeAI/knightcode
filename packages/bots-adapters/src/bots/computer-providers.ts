// Which machine a computer runs on (spec section 7): E2B by default (BOTS_COMPUTER_PROVIDER=e2b), or Docker on the host
// through the computer supervisor (docker). Each computer's bridge token and E2B sandbox are its own stored values, and it starts with the owner's
// time zone, so its clock and apps show their time. Copied from the Worker's ComputerObject constructor (the provider
// choice, #bridgeToken, #bootEnv, the sandbox's load and save).
import { readAccount } from "@knightcode/bots-core/account";
import { randomToken } from "@knightcode/bots-core/auth";
import {
	type CapabilityUrl,
	type ComputerProvider,
	computerMeta,
	parseComputerName,
	setComputerMeta,
} from "@knightcode/bots-core/computers";
import type { Database } from "@knightcode/bots-ports";
import { DockerComputerProvider } from "../providers/computer/docker/index.ts";
import { type E2BHandle, E2BComputerProvider } from "../providers/computer/e2b/index.ts";

/** The computers' settings. */
export interface ComputerSettings {
	provider: "e2b" | "docker";
	e2b: { apiKey?: string; template: string; apiUrl?: string };
	/** The computer supervisor, for Docker computers. */
	supervisor?: { url: string; token: string };
	/** Development servers only (BOTS_DEV_SEED with BOTS_DEV_COMPUTER_IDLE_MS): a shorter idle time for browser tests. */
	idleMs?: number;
}

/** The settings from the environment. */
export function computerSettingsFrom(env: Readonly<Record<string, string | undefined>>): ComputerSettings {
	const idle = env.BOTS_DEV_SEED === "1" ? Number(env.BOTS_DEV_COMPUTER_IDLE_MS) : Number.NaN;
	const apiKey = env.E2B_API_KEY?.trim();
	const apiUrl = env.E2B_API_URL?.trim();
	const supervisorUrl = env.BOTS_SUPERVISOR_URL?.trim();
	const supervisorToken = env.BOTS_SUPERVISOR_TOKEN?.trim();
	return {
		provider: env.BOTS_COMPUTER_PROVIDER?.trim() === "docker" ? "docker" : "e2b",
		e2b: {
			template: env.E2B_TEMPLATE?.trim() || "knightcode-computer",
			...(apiKey ? { apiKey } : {}),
			...(apiUrl ? { apiUrl } : {}),
		},
		...(supervisorUrl && supervisorToken
			? { supervisor: { url: supervisorUrl.replace(/\/$/, ""), token: supervisorToken } }
			: {}),
		...(idle > 0 ? { idleMs: idle } : {}),
	};
}

/** The provider factory: a provider for one computer, made per step. */
export function computerProviders(
	settings: ComputerSettings,
	database: Database,
	screenUrl: (computer: string, botId: string, mode: "view" | "control") => Promise<CapabilityUrl>,
): (computer: string) => ComputerProvider {
	return (computer) => {
		const { accountId } = parseComputerName(computer);
		const bridgeToken = () =>
			database.account(accountId, async (sql) => {
				const existing = await computerMeta(sql, computer, "bridge_token");
				if (existing) return existing;
				const token = randomToken(24);
				await setComputerMeta(sql, accountId, computer, "bridge_token", token);
				return token;
			});
		const bootEnv = async (): Promise<Record<string, string>> => {
			// A computer starts without the owner's time zone rather than not at all.
			const timeZone = await database
				.account(accountId, async (sql) => (await readAccount(sql, accountId)).timeZone)
				.catch(() => undefined);
			return timeZone ? { TZ: timeZone } : {};
		};
		if (settings.provider === "docker") {
			if (!settings.supervisor)
				throw new Error("The computer is not configured (BOTS_SUPERVISOR_URL and BOTS_SUPERVISOR_TOKEN are not set).");
			return new DockerComputerProvider({
				supervisorUrl: settings.supervisor.url,
				supervisorToken: settings.supervisor.token,
				computer,
				bridgeToken,
				screenUrl: (botId, mode) => screenUrl(computer, botId, mode),
				env: bootEnv,
			});
		}
		return new E2BComputerProvider({
			apiKey: settings.e2b.apiKey,
			template: settings.e2b.template,
			...(settings.e2b.apiUrl ? { apiUrl: settings.e2b.apiUrl } : {}),
			bridgeToken,
			screenUrl: (botId, mode) => screenUrl(computer, botId, mode),
			env: bootEnv,
			load: () =>
				database.account(accountId, async (sql) => {
					const stored = await computerMeta(sql, computer, "e2b_sandbox");
					return stored ? (JSON.parse(stored) as E2BHandle) : undefined;
				}),
			save: (handle) =>
				database.account(accountId, (sql) =>
					setComputerMeta(sql, accountId, computer, "e2b_sandbox", handle && JSON.stringify(handle)),
				),
		});
	};
}
