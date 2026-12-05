// Tests only. bots-api processes over one throwaway database, as copies of the image would run them, with the GitHub
// emulator for sign-in, the fake model server for answers and one shared in-memory object store as the bucket; and
// the browser's side: a cookie jar over fetch, GitHub sign-in through the emulator's consent page, and the UI socket
// as the web app's ThreadSocket uses it. Skips with the suite when BOTS_TEST_DATABASE_URL is unset.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { applyImmutable, type Op } from "@knightcode/chord/delta";
import type { ConversationView } from "@knightcode/bots-protocol";
import { openDatabase, openFanout, type Fanout } from "@knightcode/bots-db";
import { createTestDatabase, type TestDatabase } from "@knightcode/bots-db/testing";
import { migrateJobQueue, openJobAdder, type JobAdder } from "@knightcode/bots-adapters/providers/jobs/graphile";
import { memoryObjectStorage } from "@knightcode/bots-adapters/testing";
import { hmacHex } from "@knightcode/bots-core/channels";
import { importKek } from "@knightcode/bots-core/vault";
import type { WriteAdapter } from "@knightcode/bots-core/actions";
import type { Signups } from "@knightcode/bots-core/auth";
import { createEmulator, type Emulator } from "emulate";
import pg from "pg";
import { expect } from "vitest";
import { WebSocket } from "ws";
import { type ChannelSettings, type ConnectorSettings, connectorSettingsFrom, type EventSettings, type PushKeys } from "@knightcode/bots-adapters";
import type { ApiComposition } from "../../src/composition.ts";
import { type ApiServer, startApi } from "../../src/server.ts";
import { FAKE_MODELS, type Reply, startFakeModelServer } from "./fake-model-server.ts";

export const GITHUB = { clientId: "kb-node-github", clientSecret: "kb-node-github-secret" };
const SECRET = "slice-session-secret";
/** The key-encryption key of the tests: 32 zero bytes, as the Worker's tests used. */
const TEST_ENCRYPTION_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

export type FakeModels = Awaited<ReturnType<typeof startFakeModelServer>>;

/** What a test file shares: the database, the emulator, the model server, the bucket, and the processes it started. */
export interface ApiHarness {
	database: TestDatabase & {
		/** A query as the owner login, which sees every row: for a test to look at what was stored. */
		query<R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values?: unknown[]): Promise<pg.QueryResult<R>>;
	};
	github: Emulator;
	models: FakeModels;
	storage: ReturnType<typeof memoryObjectStorage>;
	/** The site's origin (APP_ORIGIN) every process shares, as behind one load balancer. */
	origin: string;
	processes: { api: ApiServer; composition: ApiComposition }[];
	/** Starts one bots-api process: its own pool, fanout and job adder over the shared database. */
	start(options?: {
		idleMs?: number;
		leaseTtlMs?: number;
		modelUrl?: string;
		devVaultOrigins?: string[];
		adapters?: ReadonlyMap<string, WriteAdapter>;
		/** Connectors: the provider (the Composio emulator), the hosts that may be private (the MCP emulator). */
		connectors?: Partial<ConnectorSettings>;
		/** Channels: the Telegram and Slack emulators, a recording mail sender, the inbound mail secret. */
		channels?: Partial<ChannelSettings>;
		/** Routine events: the GitHub App and the integration provider's event secret. */
		events?: EventSettings;
		/** Web Push's keys: the bots push to the owner's devices. */
		push?: PushKeys;
		/** Stripe (the emulator) and bank data (the Plaid emulator). */
		payments?: ApiComposition["payments"];
		/** The computers' provider (an in-memory fake); without it, the settings' E2B with no key. */
		computerProvider?: ApiComposition["computerProvider"];
		/** Who may make a new account; open by default. */
		signups?: Signups;
		/** Meetings: the meeting service (an emulator) and where recordings are transcribed. */
		meetings?: ApiComposition["meetings"];
	}): Promise<{ api: ApiServer; composition: ApiComposition; base: string }>;
	/** Scripts the next replies of the model server at `url` (the shared one by default); `reset` clears it first. */
	script(replies: Reply[], url?: string, reset?: boolean): Promise<Response>;
	close(): Promise<void>;
}

/** Opens the harness; call in `beforeAll` and close in `afterAll`. */
export async function openApiHarness(): Promise<ApiHarness> {
	const created = await createTestDatabase();
	const owner = new pg.Pool({ connectionString: created.ownerUrl, max: 2 });
	const database: ApiHarness["database"] = {
		...created,
		query: (text, values) => owner.query(text, values),
		drop: async () => {
			await owner.end();
			await created.drop();
		},
	};
	await migrateJobQueue(database.ownerUrl, "bots_app");
	const models = await startFakeModelServer();
	// A free port for the origin; the processes themselves listen on their own.
	const probe = createServer();
	await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
	const origin = `http://127.0.0.1:${(probe.address() as AddressInfo).port}`;
	await new Promise((resolve) => probe.close(resolve));
	const github = await createEmulator({
		service: "github",
		port: 0,
		seed: {
			github: {
				users: [{ login: "ada-test", name: "Ada Test", email: "ada@example.com" }],
				oauth_apps: [{ client_id: GITHUB.clientId, client_secret: GITHUB.clientSecret, name: "KnightCode Bots", redirect_uris: [`${origin}/auth/github/callback`] }],
			},
		},
	});
	const storage = memoryObjectStorage();
	const kek = await importKek(TEST_ENCRYPTION_KEY);
	const processes: ApiHarness["processes"] = [];

	return {
		database,
		github,
		models,
		storage,
		origin,
		processes,
		async start(options = {}) {
			const opened = openDatabase(database.runtimeUrl, { applicationName: "api-test", poolMax: 8 });
			const fanout: Fanout = await openFanout({ connectionString: database.runtimeUrl });
			const jobs: JobAdder = await openJobAdder(database.runtimeUrl);
			const composition: ApiComposition = {
				port: 0,
				database: opened,
				fanout,
				jobs,
				expectedMigrations: [],
				sessionSecret: SECRET,
				appOrigin: origin,
				desktopOrigin: "app://desktop",
				oauth: { appOrigin: origin, github: GITHUB, google: { clientId: "", clientSecret: "" }, emulateGithubUrl: github.url, ...(options.signups ? { signups: options.signups } : {}) },
				models: { devModel: { url: options.modelUrl ?? models.url, ids: FAKE_MODELS } },
				storage,
				kek,
				devRoutes: true,
				devVaultOrigins: options.devVaultOrigins ?? [],
				...(options.adapters ? { adapters: options.adapters } : {}),
				// The origin is an IP address, so the panels' origin is set, as a deployment reached by address sets it.
				connectors: { ...connectorSettingsFrom({ SANDBOX_ORIGIN: "http://sandbox.test" }, origin), ...options.connectors },
				channels: { mailDomain: "bots.knightcode.dev", slack: {}, ...options.channels },
				events: options.events ?? {},
				...(options.meetings ? { meetings: options.meetings } : {}),
				...(options.push ? { push: options.push } : {}),
				payments: options.payments ?? { stripe: {} },
				computers: { provider: "e2b", e2b: { template: "knightcode-computer" } },
				...(options.computerProvider ? { computerProvider: options.computerProvider } : {}),
				async close() {
					await jobs.close();
					await fanout.close();
					await opened.close();
				},
			};
			const api = await startApi(composition, {
				...(options.idleMs ? { idleMs: options.idleMs } : {}),
				...(options.leaseTtlMs ? { leaseTtlMs: options.leaseTtlMs } : {}),
			});
			processes.push({ api, composition });
			return { api, composition, base: `http://127.0.0.1:${api.port}` };
		},
		script: (replies, url = models.url, reset = false) =>
			fetch(`${url.replace(/\/v1$/, "")}/__script`, { method: "POST", body: JSON.stringify({ replies, ...(reset ? { reset: true } : {}) }) }),
		async close() {
			for (const { api, composition } of processes.splice(0)) {
				await api.stop().catch(() => undefined);
				await composition.close().catch(() => undefined);
			}
			await github.close();
			await models.close();
			await database.drop();
		},
	};
}

/** A browser's cookie jar for one origin. */
export function browser(base: string) {
	const jar = new Map<string, string>();
	const keep = (response: Response) => {
		for (const header of response.headers.getSetCookie()) {
			const [pair] = header.split(";");
			const [name, ...value] = pair!.split("=");
			if (value.join("=") === "") jar.delete(name!);
			else jar.set(name!, value.join("="));
		}
		return response;
	};
	const cookie = () => [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
	const send = async (method: string, path: string, body: unknown) =>
		keep(
			await fetch(`${base}${path}`, {
				method,
				headers: { cookie: cookie(), "content-type": "application/json", origin: base },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
		);
	return {
		cookie,
		async get(path: string) {
			return keep(await fetch(`${base}${path}`, { headers: { cookie: cookie() }, redirect: "manual" }));
		},
		post: (path: string, body: unknown) => send("POST", path, body),
		/** A form's submit, as the browser sends it from this site: the redirect it answers is not followed. */
		async submit(path: string) {
			return keep(await fetch(`${base}${path}`, { method: "POST", headers: { cookie: cookie(), origin: base }, redirect: "manual" }));
		},
		patch: (path: string, body: unknown) => send("PATCH", path, body),
		put: (path: string, body: unknown) => send("PUT", path, body),
		delete: (path: string, body?: unknown) => send("DELETE", path, body),
		keep,
	};
}

export type Browser = ReturnType<typeof browser>;

/** Signs in with GitHub through the emulator's consent page, as the browser does; the page it lands on. */
export async function signInWithGitHub(client: Browser): Promise<string> {
	return throughGitHub(client, await client.get("/auth/github?next=/"));
}

/** Links the emulator's GitHub user to the signed-in account, from account settings; where the browser lands. */
export async function linkGitHub(client: Browser, next = "/settings/account"): Promise<string> {
	return throughGitHub(client, await client.submit(`/auth/github/link?next=${encodeURIComponent(next)}`), 303);
}

/** From the redirect to GitHub's consent page, through consent, to the callback's redirect: where it lands. */
async function throughGitHub(client: Browser, start: Response, status = 302): Promise<string> {
	expect(start.status).toBe(status);
	const page = await fetch(start.headers.get("location")!);
	const html = await page.text();
	const form = /<form[^>]*action="([^"]+)"[^>]*>([\s\S]*?)<\/form>/.exec(html);
	if (!form) throw new Error(`no consent form (status ${page.status})`);
	const fields = new URLSearchParams();
	for (const input of form[2]!.matchAll(/<input[^>]*name="([^"]+)"[^>]*value="([^"]*)"[^>]*>/g)) fields.set(input[1]!, input[2]!.replace(/&amp;/g, "&"));
	const consent = await fetch(new URL(form[1]!, page.url), { method: "POST", body: fields, redirect: "manual" });
	const back = new URL(consent.headers.get("location")!);
	const done = await client.get(`${back.pathname}${back.search}`);
	expect(done.status).toBe(302);
	return done.headers.get("location")!;
}

/** The UI socket, as the web app's ThreadSocket uses it: views by bot, with ops applied in version order. */
export async function uiSocket(base: string, ticket: string) {
	const ws = new WebSocket(`${base.replace("http", "ws")}/api/socket`);
	const views = new Map<string, { version: number; view: ConversationView }>();
	// A group chat is sent whole on every change.
	const groupViews = new Map<string, ConversationView>();
	const events: { kind: string }[] = [];
	const errors: string[] = [];
	const streamed = new Map<string, string[]>();
	ws.on("message", (data) => {
		const frame = JSON.parse(data.toString()) as {
			type: string;
			botId?: string;
			groupId?: string;
			version?: number;
			view?: ConversationView;
			ops?: Op[];
			event?: { kind: string };
			code?: string;
		};
		if (frame.type === "event") events.push(frame.event!);
		if (frame.type === "error") errors.push(frame.code!);
		if (frame.groupId && frame.type === "view") groupViews.set(frame.groupId, frame.view!);
		if (!frame.botId) return;
		const held = views.get(frame.botId);
		if (frame.type === "view") views.set(frame.botId, { version: frame.version!, view: frame.view! });
		else if (frame.type === "ops" && held && frame.version === held.version + 1)
			views.set(frame.botId, { version: frame.version, view: applyImmutable(held.view, frame.ops!) });
		const view = views.get(frame.botId)?.view;
		const streaming = view?.entries.find((entry) => entry.kind === "message" && entry.streaming);
		if (streaming?.kind === "message") streamed.set(frame.botId, [...(streamed.get(frame.botId) ?? []), streaming.text]);
	});
	await new Promise((resolve) => ws.once("open", resolve));
	ws.send(JSON.stringify({ type: "auth", ticket }));
	const ready = await new Promise<{ type: string }>((resolve) => ws.once("message", (data) => resolve(JSON.parse(data.toString()))));
	expect(ready.type).toBe("ready");
	return {
		ws,
		events,
		errors,
		streamed,
		view: (botId: string) => views.get(botId)?.view,
		groupView: (groupId: string) => groupViews.get(groupId),
		messages: (botId: string) =>
			(views.get(botId)?.view.entries ?? []).flatMap((entry) => (entry.kind === "message" && !entry.streaming ? [`${entry.role}: ${entry.text}`] : [])),
		send: (frame: unknown) => ws.send(JSON.stringify(frame)),
	};
}

/** A signed-in test account (`/__dev/session`) with the fake model chosen for new bots, and a bot of it. */
export async function accountWithBot(base: string, name: string): Promise<{ client: Browser; accountId: string; bot: { id: string; name: string } }> {
	const client = browser(base);
	const { accountId } = (await (await client.post("/__dev/session", {})).json()) as { accountId: string };
	await client.patch("/api/account", { defaultModel: { provider: "fake", modelId: "fake-model" } });
	const bot = (await (await client.post("/api/bots", { name })).json()) as { id: string; name: string };
	return { client, accountId, bot };
}

/** A ticket for the UI socket. */
export async function socketTicket(client: Browser): Promise<string> {
	return ((await (await client.post("/api/tickets", { scope: "socket" })).json()) as { ticket: string }).ticket;
}

/** A delivery from the forwarding Worker, signed with `secret` as it signs them. */
export async function postMail(base: string, secret: string, mail: { from: string; to: string; raw: string }): Promise<Response> {
	const body = JSON.stringify(mail);
	const timestamp = String(Math.floor(Date.now() / 1000));
	return fetch(`${base}/hooks/email`, {
		method: "POST",
		headers: { "content-type": "application/json", "x-mail-timestamp": timestamp, "x-mail-signature": await hmacHex(secret, `${timestamp}.${body}`) },
		body,
	});
}

/** A raw mail with the headers a test needs. */
export function rawMail(mail: { subject: string; body: string; messageId?: string; references?: string; authenticated?: boolean }): string {
	return [
		`Subject: ${mail.subject}`,
		...(mail.messageId ? [`Message-ID: ${mail.messageId}`] : []),
		...(mail.references ? [`References: ${mail.references}`] : []),
		...(mail.authenticated ? ["Authentication-Results: mx.example; spf=pass smtp.mailfrom=example.com"] : []),
		"",
		mail.body,
	].join("\r\n");
}
