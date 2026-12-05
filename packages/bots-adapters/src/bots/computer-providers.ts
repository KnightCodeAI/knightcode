// Which machine a computer runs on (spec section 7): E2B by default (COMPUTER_PROVIDER=e2b), or Docker on the host
// through the computer supervisor (docker). Each computer's bridge token and E2B sandbox are its own stored values, and it starts with the owner's
// time zone, so its clock and apps show their time. Copied from the Worker's ComputerObject constructor (the provider
// choice, #bridgeToken, #bootEnv, the sandbox's load and save).
import { readAccount } from "@knightcode/bots-core/account";
import { randomToken } from "@knightcode/bots-core/auth";
import {
	type ComputerProvider,
	computerMeta,
	parseComputerName,
	setComputerMeta,
} from "@knightcode/bots-core/computers";
import type { Database } from "@knightcode/bots-ports";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DockerComputerProvider } from "../providers/computer/docker/index.ts";
import { type E2BHandle, E2BComputerProvider } from "../providers/computer/e2b/index.ts";
import { FakeComputerProvider } from "../testing/fake-computer.ts";

/**
 * A fake computer whose state is read from `file` before each call and written back after it, so every process works
 * on the same machine. The calls of one process do not overlap another's in the browser tests, which run one at a time.
 */
function sharedFake(fake: FakeComputerProvider, file: string): FakeComputerProvider {
	const load = () => {
		if (existsSync(file)) fake.loadState(readFileSync(file, "utf8"));
	};
	const save = () => {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, fake.saveState());
	};
	return new Proxy(fake, {
		get(target, property) {
			const value = Reflect.get(target, property, target) as unknown;
			if (typeof value !== "function" || property === "saveState" || property === "loadState") return value;
			return (...args: unknown[]) => {
				load();
				const result = (value as (...args: unknown[]) => unknown).apply(target, args);
				if (result instanceof Promise) return result.finally(save);
				save();
				return result;
			};
		},
	});
}

/** The computers' settings. */
export interface ComputerSettings {
	/** fake: development servers and the browser tests only (BOTS_DEV_SEED), an in-memory computer per process. */
	provider: "e2b" | "docker" | "fake";
	e2b: { apiKey?: string; template: string; apiUrl?: string };
	/** The computer supervisor, for Docker computers. */
	supervisor?: { url: string; token: string };
	/** Development servers only (BOTS_DEV_SEED with BOTS_DEV_COMPUTER_IDLE_MS): a shorter idle time for browser tests. */
	idleMs?: number;
	/**
	 * Development servers only (BOTS_DEV_SEED with BOTS_DEV_FAKE_COMPUTER_DIR): where fake computers keep their state, so
	 * the API and the worker reach the same machine, as they reach one E2B sandbox.
	 */
	fakeStateDir?: string;
}

/** The settings from the environment. */
export function computerSettingsFrom(env: Readonly<Record<string, string | undefined>>): ComputerSettings {
	const idle = env.BOTS_DEV_SEED === "1" ? Number(env.BOTS_DEV_COMPUTER_IDLE_MS) : Number.NaN;
	const apiKey = env.E2B_API_KEY?.trim();
	const apiUrl = env.E2B_API_URL?.trim();
	const supervisorUrl = env.COMPUTER_SUPERVISOR_URL?.trim();
	const supervisorToken = env.COMPUTER_SUPERVISOR_TOKEN?.trim();
	return {
		provider:
			env.COMPUTER_PROVIDER?.trim() === "docker"
				? "docker"
				: env.COMPUTER_PROVIDER?.trim() === "fake" && env.BOTS_DEV_SEED === "1"
					? "fake"
					: "e2b",
		e2b: {
			template: env.E2B_TEMPLATE?.trim() || "knightcode-computer",
			...(apiKey ? { apiKey } : {}),
			...(apiUrl ? { apiUrl } : {}),
		},
		...(supervisorUrl && supervisorToken
			? { supervisor: { url: supervisorUrl.replace(/\/$/, ""), token: supervisorToken } }
			: {}),
		...(idle > 0 ? { idleMs: idle } : {}),
		...(env.BOTS_DEV_SEED === "1" && env.BOTS_DEV_FAKE_COMPUTER_DIR?.trim()
			? { fakeStateDir: env.BOTS_DEV_FAKE_COMPUTER_DIR.trim() }
			: {}),
	};
}

/** The provider factory: a provider for one computer, made per step. */
export function computerProviders(
	settings: ComputerSettings,
	database: Database,
): (computer: string) => ComputerProvider {
	const fakes = new Map<string, FakeComputerProvider>();
	return (computer) => {
		if (settings.provider === "fake") {
			const fake = fakes.get(computer) ?? new FakeComputerProvider();
			fakes.set(computer, fake);
			return settings.fakeStateDir
				? sharedFake(fake, join(settings.fakeStateDir, `${encodeURIComponent(computer)}.json`))
				: fake;
		}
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
				throw new Error(
					"The computer is not configured (COMPUTER_SUPERVISOR_URL and COMPUTER_SUPERVISOR_TOKEN are not set).",
				);
			return new DockerComputerProvider({
				supervisorUrl: settings.supervisor.url,
				supervisorToken: settings.supervisor.token,
				computer,
				bridgeToken,
				env: bootEnv,
			});
		}
		return new E2BComputerProvider({
			apiKey: settings.e2b.apiKey,
			template: settings.e2b.template,
			...(settings.e2b.apiUrl ? { apiUrl: settings.e2b.apiUrl } : {}),
			bridgeToken,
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
