// The real backend for the browser tests (BOTS_BACKEND=real): the Node stack (bots-api and bots-worker, as two
// processes) on a fresh Postgres database (BOTS_TEST_DATABASE_URL) and the test S3 server (BOTS_TEST_S3_URL), with the
// API on a fixed port (Vite proxies its paths to it), the emulated third-party services, a stand-in for the mail API
// that records every message, the fake computer, and the fake model server, offered as the provider "fake". Nothing
// deployed is touched. Returns the teardown.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createTestDatabase } from "@knightcode/bots-db/testing";
import { migrateJobQueue } from "@knightcode/bots-adapters/providers/jobs/graphile";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { generateKeyPairSync } from "node:crypto";
import { createEmulator } from "emulate";
import { TEST_OAUTH } from "./support/emulate.config.ts";
import { emulatorBindings, stopEmulators } from "./support/emulators.ts";
import { FAKE_MODELS, startFakeModelServer } from "./support/fake-model-server.ts";

export const WEB_ORIGIN = "http://localhost:5190";
export const WORKER_PORT = 8799;
export const WORKER_URL = `http://127.0.0.1:${WORKER_PORT}`;

const app = fileURLToPath(new URL("../..", import.meta.url));
const repo = fileURLToPath(new URL("../../../..", import.meta.url));
const at = (path: string) => resolve(app, path).replace(/\\/g, "/");

export default async function globalSetup(): Promise<() => Promise<void>> {
	const bindings = await emulatorBindings();
	// The GitHub App: a key of its own, its webhooks sent to bots-api, installed on the test user's account.
	const appKey = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "pkcs1", format: "pem" } }).privateKey;
	const githubWebhookSecret = "e2e-github-webhook-secret";
	const slackSigningSecret = "e2e-slack-signing-secret";
	// GitHub sign-in in the browser comes back to the web app's own origin.
	const github = await createEmulator({
		service: "github",
		port: 0,
		seed: {
			// The test acts on GitHub as ada-test (opening the pull request) with this token.
			tokens: { "e2e-ada-token": { login: "ada-test", scopes: ["repo", "user"] } },
			github: {
				users: [{ login: "ada-test", name: "Ada Test", email: "ada@example.com" }],
				repos: [{ owner: "ada-test", name: "widgets", auto_init: true }],
				apps: [
					{
						app_id: 4242,
						slug: "knightcode-bots",
						name: "KnightCode Bots",
						private_key: appKey,
						permissions: { pull_requests: "write", issues: "write", contents: "read" },
						events: ["pull_request", "issue_comment"],
						webhook_url: `${WORKER_URL}/hooks/github`,
						webhook_secret: githubWebhookSecret,
						installations: [{ installation_id: 7701, account: "ada-test", repository_selection: "all" }],
					},
				],
				oauth_apps: [
					{
						client_id: TEST_OAUTH.github.clientId,
						client_secret: TEST_OAUTH.github.clientSecret,
						name: "KnightCode Bots",
						redirect_uris: [`${WEB_ORIGIN}/auth/github/callback`],
					},
				],
			},
		},
	});
	// Slack: one workspace, and the app's OAuth registered for the web app's callback.
	const slack = await createEmulator({
		service: "slack",
		port: 0,
		seed: {
			slack: {
				team: { name: "Acme", domain: "acme" },
				users: [{ name: "ada", real_name: "Ada Test", email: "ada@example.com" }],
				channels: [{ name: "general", topic: "General" }],
				oauth_apps: [
					{
						client_id: "kb-e2e-slack",
						client_secret: "kb-e2e-slack-secret",
						app_id: "A0E2E0001",
						name: "KnightCode Bots",
						redirect_uris: [`${WEB_ORIGIN}/auth/slack/callback`],
						scopes: ["app_mentions:read", "channels:history", "chat:write", "im:history", "im:write", "users:read"],
					},
				],
			},
		},
	});
	const models = await startFakeModelServer();
	const state = at(".e2e");
	rmSync(state, { recursive: true, force: true });
	mkdirSync(state, { recursive: true });
	// Kept for reading after a run: both processes' output, and every mail sent (one JSON line each).
	const logFile = `${state}/dev.log`;
	const mailFile = `${state}/mail.jsonl`;
	writeFileSync(mailFile, "");
	// The mail API's stand-in: what the Cloudflare mail provider sends is recorded, and accepted.
	const mailApi = createServer((request, response) => {
		let body = "";
		request.on("data", (chunk) => (body += chunk));
		request.on("end", () => {
			appendFileSync(mailFile, `${body.replace(/\n/g, " ")}\n`);
			response.writeHead(200, { "content-type": "application/json" }).end('{"success":true,"result":{"delivered":[],"queued":[],"permanent_bounces":[]}}');
		});
	});
	await new Promise<void>((resolve) => mailApi.listen(0, "127.0.0.1", resolve));
	const mailUrl = `http://127.0.0.1:${(mailApi.address() as AddressInfo).port}`;
	if (!process.env.BOTS_TEST_DATABASE_URL) throw new Error("BOTS_TEST_DATABASE_URL is not set: the real backend needs a Postgres server");
	const s3 = process.env.BOTS_TEST_S3_URL;
	if (!s3) throw new Error("BOTS_TEST_S3_URL is not set: the real backend needs an S3 server");
	const database = await createTestDatabase();
	await migrateJobQueue(database.ownerUrl, "bots_app");
	const bucket = new URL(s3);
	const inboundMailSecret = "e2e-inbound-mail-secret";
	const env: Record<string, string> = {
		...bindings,
		DATABASE_URL: database.runtimeUrl,
		DATABASE_MIGRATION_URL: database.ownerUrl,
		PORT: String(WORKER_PORT),
		WORKER_HEALTH_PORT: String(WORKER_PORT - 1),
		EMULATE_GITHUB_URL: github.url,
		APP_ORIGIN: WEB_ORIGIN,
		SESSION_SECRET: "e2e-session-secret",
		ENCRYPTION_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
		COMPUTER_PROVIDER: "fake",
		BOTS_DEV_SEED: "1",
		BOTS_DEV_MODEL_URL: models.url,
		BOTS_DEV_MODEL_IDS: FAKE_MODELS.join(","),
		BOTS_DEV_COMPUTER_IDLE_MS: "15000",
		// The API and the worker reach the same fake computer (state cleared with the rest of .e2e above).
		BOTS_DEV_FAKE_COMPUTER_DIR: `${state}/computers`,
		BOTS_DEV_VAULT_ORIGINS: new URL(models.url).origin,
		S3_ENDPOINT: `${bucket.protocol}//${bucket.host}`,
		S3_BUCKET: bucket.pathname.replace(/^\/+|\/+$/g, ""),
		S3_ACCESS_KEY_ID: decodeURIComponent(bucket.username),
		S3_SECRET_ACCESS_KEY: decodeURIComponent(bucket.password),
		S3_REGION: "us-east-1",
		S3_PATH_STYLE: "true",
		S3_PREFIX: `e2e-${Date.now()}`,
		CLOUDFLARE_ACCOUNT_ID: "e2e-account",
		CLOUDFLARE_EMAIL_API_TOKEN: "e2e-mail-token",
		CLOUDFLARE_EMAIL_API_URL: mailUrl,
		INBOUND_MAIL_SECRET: inboundMailSecret,
		STRIPE_WEBHOOK_SECRET: "e2e-stripe-webhook-secret",
		// Stripe test mode's single-use cards (the published test card, nothing charged): live Stripe issues none
		// until agent payments access is granted.
		BOTS_DEV_PAYMENTS: "test",
		GITHUB_APP_ID: "4242",
		GITHUB_APP_PRIVATE_KEY: appKey,
		GITHUB_APP_WEBHOOK_SECRET: githubWebhookSecret,
		SLACK_SIGNING_SECRET: slackSigningSecret,
		SLACK_CLIENT_ID: "kb-e2e-slack",
		SLACK_CLIENT_SECRET: "kb-e2e-slack-secret",
		SLACK_OAUTH_URL: slack.url,
		SLACK_API_URL: `${slack.url}/api`,
	};
	let log = "";
	const keep = (chunk: Buffer) => {
		log += chunk;
		appendFileSync(logFile, chunk);
	};
	let stopping = false;
	const children: Record<"api" | "worker", ChildProcess | undefined> = { api: undefined, worker: undefined };
	// The stop-condition suite kills the API mid-run: it is started again on the same database, and the next test's
	// fixture waits for it.
	const start = (role: "api" | "worker") => {
		const child = spawn(process.platform === "win32" ? "bun.exe" : "bun", [`apps/bots-${role}/src/main.ts`], {
			cwd: repo,
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, ...env },
		});
		children[role] = child;
		child.stdout?.on("data", keep);
		child.stderr?.on("data", keep);
		if (role === "api") writeFileSync(`${state}/worker.pid`, String(child.pid ?? ""));
		child.on("exit", () => {
			if (stopping) return;
			appendFileSync(logFile, `\n[e2e] bots-${role} exited; starting it again\n`);
			start(role);
		});
	};
	start("api");
	start("worker");
	const deadline = Date.now() + 120_000;
	for (;;) {
		const ready = await fetch(`${WORKER_URL}/api/account`).then(
			(response) => response.status === 401,
			() => false,
		);
		if (ready) break;
		if (Date.now() > deadline) throw new Error(`bots-api did not start:\n${log.slice(-4000)}`);
		await new Promise((done) => setTimeout(done, 500));
	}
	process.env.BOTS_FAKE_MODEL_URL = models.url;
	process.env.E2E_GITHUB_URL = github.url;
	process.env.E2E_SLACK_URL = slack.url;
	process.env.E2E_GITHUB_WEBHOOK_SECRET = githubWebhookSecret;
	process.env.E2E_SLACK_SIGNING_SECRET = slackSigningSecret;
	process.env.E2E_WORKER_PID_FILE = `${state}/worker.pid`;
	process.env.E2E_WORKER_URL = WORKER_URL;
	process.env.E2E_TELEGRAM_URL = bindings.TELEGRAM_API_URL;
	process.env.E2E_COMPOSIO_URL = bindings.COMPOSIO_BASE_URL;
	process.env.E2E_COMPOSIO_KEY = bindings.COMPOSIO_API_KEY;
	process.env.E2E_MCP_URL = bindings.EMULATE_MCP_URL;
	process.env.E2E_TELEGRAM_SECRET = bindings.TELEGRAM_WEBHOOK_SECRET;
	process.env.E2E_DEV_LOG = logFile;
	process.env.E2E_MAIL_LOG = mailFile;
	process.env.E2E_INBOUND_MAIL_SECRET = inboundMailSecret;
	return async () => {
		stopping = true;
		for (const child of Object.values(children)) {
			if (!child?.pid) continue;
			if (process.platform === "win32") spawnSync("taskkill", ["/T", "/F", "/PID", String(child.pid)]);
			else child.kill("SIGTERM");
		}
		await Promise.all([models.close(), github.close(), slack.close(), stopEmulators(), new Promise((resolve) => mailApi.close(resolve))]);
		// E2E_KEEP=1 keeps the database for reading after a failed run (its URL is in the log).
		if (process.env.E2E_KEEP === "1") console.log(`[e2e] kept the database: ${database.ownerUrl}`);
		else await database.drop().catch(() => undefined);
	};
}
