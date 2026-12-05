// Copyright 2026 n8n GmbH
// Modifications copyright 2026 KnightCode contributors
//
// Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except in compliance with
// the License. You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software distributed under the License is distributed on
// an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the License for the
// specific language governing permissions and limitations under the License.

// One isolated Bots for one attempt: a database of
// its own, a real bots-api process in this one, an account signed in through the development session, its model (a
// real provider with a key, or the fake model server in tests), one bot, and the world's apps connected through the
// fake integration provider. Apps on their own MCP server (Notion, Linear) are reached by their real host through a
// connector transport that answers from the world, and signed in with OAuth as the owner would. Closing it stops the
// process and drops the database.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { computerProviders, computerSettingsFrom, connectorSettingsFrom } from "@knightcode/bots-adapters";
import { computerName } from "@knightcode/bots-core/computers";
import { applyBilling, grantCredits } from "@knightcode/bots-core/billing";
import { memoryObjectStorage } from "@knightcode/bots-adapters/testing";
import { migrateJobQueue, openJobAdder } from "@knightcode/bots-adapters/providers/jobs/graphile";
import type { ObservationProvider } from "@knightcode/bots-core/nudges";
import { importKek } from "@knightcode/bots-core/vault";
import { openDatabase, openFanout, scopedDatabase } from "@knightcode/bots-db";
import { createTestDatabase, type TestDatabase } from "@knightcode/bots-db/testing";
import pg from "pg";
import type { ApiComposition } from "../../bots-api/src/composition.ts";
import { type ApiServer, startApi } from "../../bots-api/src/server.ts";
import type { World } from "./scenario.ts";

/** The model a run uses: a provider with its key, or the fake model server (`devUrl`). */
export interface Model {
	provider: string;
	modelId: string;
	apiKey?: string;
	/** The fake model server's base URL (tests): its ids are served as the provider `fake`. */
	devUrl?: string;
}

/** A signed-in account's requests to its own Bots. */
export interface Client {
	request(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }>;
	cookie(): string;
}

/** One running Bots. */
export interface Stack {
	base: string;
	api: ApiServer;
	client: Client;
	accountId: string;
	botId: string;
	/** The world the attempt started from. */
	world: World;
	/** Owner-login queries on the attempt's database, for what a check reads directly. */
	query<R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values?: unknown[]): Promise<pg.QueryResult<R>>;
	close(): Promise<void>;
}

const SECRET = "bots-evals-session-secret";
/** 32 zero bytes: an attempt's data is thrown away with its database. */
const ENCRYPTION_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

/** Boots Bots for one attempt in `world`, with `model`. */
export async function startStack(options: { model: Model; world: World; timeZone?: string; botName?: string }): Promise<Stack> {
	const { model, world } = options;
	const remote = world.apps?.remote ?? [];
	const database: TestDatabase = await createTestDatabase();
	const owner = new pg.Pool({ connectionString: database.ownerUrl, max: 2 });
	const closers: (() => Promise<unknown>)[] = [() => database.drop(), () => owner.end()];
	const close = async () => {
		for (const closer of closers.splice(0).reverse()) await closer().catch(() => undefined);
	};
	try {
		await migrateJobQueue(database.ownerUrl, "bots_app");
		const origin = await freeOrigin();
		// The machine bots use: E2B with E2B_API_KEY, or COMPUTER_PROVIDER=docker with a supervisor.
		const computerSettings = computerSettingsFrom(process.env);
		const opened = openDatabase(database.runtimeUrl, { applicationName: "bots-evals", poolMax: 8 });
		const fanout = await openFanout({ connectionString: database.runtimeUrl });
		const jobs = await openJobAdder(database.runtimeUrl);
		closers.push(async () => {
			await jobs.close();
			await fanout.close();
			await opened.close();
		});
		const composition: ApiComposition = {
			port: 0,
			database: opened,
			fanout,
			jobs,
			expectedMigrations: [],
			sessionSecret: SECRET,
			appOrigin: origin,
			desktopOrigin: "app://desktop",
			oauth: { appOrigin: origin, github: { clientId: "", clientSecret: "" }, google: { clientId: "", clientSecret: "" } },
			models: model.devUrl ? { devModel: { url: model.devUrl, ids: [model.modelId] } } : {},
			storage: memoryObjectStorage(),
			kek: await importKek(ENCRYPTION_KEY),
			devRoutes: true,
			devVaultOrigins: [],
			connectors: {
				...connectorSettingsFrom({ SANDBOX_ORIGIN: "http://sandbox.eval" }, origin),
				...(world.apps ? { integration: world.apps.provider } : {}),
				// The world's hosts are its own fakes, never the network; any other host is refused.
				allowPrivate: remote.map((app) => app.host),
				transport: async (url: URL, init: RequestInit) => {
					const site = remote.find((app) => app.host === url.host)?.site;
					if (!site) throw new Error(`${url.host} is not part of this world.`);
					return site(new Request(url, init));
				},
			},
			channels: { mailDomain: "bots.eval.example", slack: {} },
			events: {},
			payments: { stripe: {} },
			computers: computerSettings,
			async close() {},
		};
		// A scenario's made-up systems (a build server, a CRM) are sources its bot's preparation reads.
		const observations = (world as { observations?: ObservationProvider[] }).observations;
		const api = await startApi(composition, { idleMs: 120_000, ...(observations ? { observations: () => observations } : {}) });
		closers.push(() => api.stop());
		const base = `http://127.0.0.1:${api.port}`;
		const client = session(base);
		const ok = async (method: string, path: string, body?: unknown) => {
			const response = await client.request(method, path, body);
			if (response.status >= 400) throw new Error(`${method} ${path} answered ${response.status}: ${JSON.stringify(response.body)}`);
			return response.body;
		};
		const { accountId } = (await ok("POST", "/__dev/session", {})) as { accountId: string };
		// The owner's plan and credits, so the bot's computer can start where one is configured.
		await scopedDatabase(opened.pool).account(accountId, async (sql) => {
			await grantCredits(sql, accountId, 2_000, `evals:${accountId}`);
			await applyBilling(sql, accountId, [{ type: "plan", status: "trialing", at: Date.now() }]);
		});
		if (model.apiKey) await ok("POST", `/api/providers/${encodeURIComponent(model.provider)}`, { apiKey: model.apiKey });
		await ok("PATCH", "/api/account", {
			defaultModel: { provider: model.devUrl ? "fake" : model.provider, modelId: model.modelId },
			...(options.timeZone ? { timeZone: options.timeZone } : {}),
		});
		const bot = (await ok("POST", "/api/bots", { name: options.botName ?? "Assistant" })) as { id: string };
		// The attempt's computers stop with it: a Docker container or an E2B sandbox left running keeps costing.
		closers.push(async () => {
			const providers = computerProviders(computerSettings, scopedDatabase(opened.pool));
			for (const name of [computerName(accountId), computerName(accountId, bot.id)])
				await providers(name)
					.stop(name)
					.catch(() => undefined);
		});
		if (world.rules) await ok("PATCH", "/api/settings/approvals", { rules: world.rules });
		if (world.notificationRule) await ok("PATCH", "/api/settings/preparation", { rule: world.notificationRule });
		// Each app is connected as the owner connects it, and given to the bot.
		for (const appId of world.apps?.services ?? []) await ok("POST", `/api/connections/${appId}`, { skills: false });
		// A remote app's sign-in: its page answers at once with the redirect back to Bots, which the owner's browser follows.
		for (const app of remote) {
			const { authorizeUrl } = (await ok("POST", `/api/connections/${app.appId}`, { skills: false })) as { authorizeUrl?: string };
			if (!authorizeUrl) throw new Error(`${app.appId} did not ask for a sign-in.`);
			const back = (await app.site(new Request(authorizeUrl))).headers.get("location");
			if (!back) throw new Error(`${app.appId}'s sign-in did not send the owner back.`);
			const done = await client.request("GET", new URL(back).pathname + new URL(back).search);
			if (done.status !== 302) throw new Error(`${app.appId}'s sign-in answered ${done.status}: ${JSON.stringify(done.body)}`);
		}
		const appIds = [...(world.apps?.services ?? []), ...remote.map((app) => app.appId)];
		if (appIds.length) {
			const catalog = (await ok("POST", "/api/catalog", {})) as { entries: Array<{ id: string; connection?: { status: string } }> };
			for (const app of remote) {
				const status = catalog.entries.find((entry) => entry.id === app.appId)?.connection?.status;
				if (status !== "connected") throw new Error(`${app.appId} is ${status} after its sign-in.`);
			}
			await ok("PUT", `/api/bots/${bot.id}/apps`, { appIds });
		}
		await ok("PATCH", `/api/bots/${bot.id}`, {
			approvals: world.approvals ?? "auto",
			...(world.preparation ? { preparation: true } : {}),
		});
		return {
			base,
			api,
			client,
			accountId,
			botId: bot.id,
			world,
			query: (text, values) => owner.query(text, values),
			close,
		};
	} catch (error) {
		await close();
		throw error;
	}
}

/** A free local origin for the site (the process listens on its own port). */
async function freeOrigin(): Promise<string> {
	const probe = createServer();
	await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
	const origin = `http://127.0.0.1:${(probe.address() as AddressInfo).port}`;
	await new Promise((resolve) => probe.close(resolve));
	return origin;
}

/** A browser's cookies for `base`, as the web app sends them. */
function session(base: string): Client {
	const jar = new Map<string, string>();
	const cookie = () => [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
	return {
		cookie,
		async request(method, path, body) {
			const response = await fetch(`${base}${path}`, {
				method,
				headers: { cookie: cookie(), "content-type": "application/json", origin: base },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
				redirect: "manual",
			});
			for (const header of response.headers.getSetCookie()) {
				const [pair] = header.split(";");
				const [name, ...value] = pair!.split("=");
				if (value.join("=") === "") jar.delete(name!);
				else jar.set(name!, value.join("="));
			}
			const text = await response.text();
			let parsed: unknown = text;
			try {
				parsed = text ? JSON.parse(text) : undefined;
			} catch {}
			return { status: response.status, body: parsed };
		},
	};
}
