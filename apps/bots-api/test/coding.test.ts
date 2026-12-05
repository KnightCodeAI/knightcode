// Coding runs on Node (node-runtime.md section 11.13), against a real Postgres (skipped without
// BOTS_TEST_DATABASE_URL): a live run's one shared sign-in (refreshed once, never with its refresh token), its reports,
// the pull request opened as the app with the commits in the bot's name, the bot told how it went, Activity listing it,
// GitHub's close reaching only the bot's own account's card, a finished run's token opening nothing, a failed run's
// reason, the owner's Stop, and a run past its two hours stopped by the bot's alarm (its computer let go). From the
// Worker's coding.test.ts (its last two cases; the first two are in bots-core), with Stop and the two-hour limit added;
// the bot object's calls became the run's routes, the hook and Activity's routes.
import { addCard, hostEntries } from "@knightcode/bots-core/threads";
import { hmacHex } from "@knightcode/bots-core/channels";
import { acquireComputer, type BotComputersConfig, checkCoding } from "@knightcode/bots-adapters";
import { FakeComputerProvider } from "@knightcode/bots-adapters/testing";
import { grantCredits } from "@knightcode/bots-core/billing";
import { branchFor, insertCodingRun, RUN_LIMIT_MS, setRunLease, signRunToken } from "@knightcode/bots-core/runs";
import { accountCredentials } from "@knightcode/bots-core/vault";
import { scopedDatabase } from "@knightcode/bots-db";
import { testServerUrl } from "@knightcode/bots-db/testing";
import type { CodingSettings, Entry, Run } from "@knightcode/bots-protocol";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { accountWithBot, type ApiHarness, type Browser, openApiHarness } from "./support/api-harness.ts";

const GITHUB = "https://api.github.test";
const WEBHOOK_SECRET = "test-github-webhook-secret";
const realFetch = globalThis.fetch;

describe.skipIf(!testServerUrl)("coding", () => {
	let harness: ApiHarness;
	let front = "";
	let started: Awaited<ReturnType<ApiHarness["start"]>>;
	let pool: pg.Pool;
	/** The bots' computer (one fake machine for every account here). */
	const computer = new FakeComputerProvider();

	beforeAll(async () => {
		harness = await openApiHarness();
		// The app's key: its JWT is signed for real.
		const keys = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
		const pkcs8 = new Uint8Array((await crypto.subtle.exportKey("pkcs8", keys.privateKey)) as ArrayBuffer);
		const privateKey = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...pkcs8))}\n-----END PRIVATE KEY-----`;
		started = await harness.start({ idleMs: 30_000, computerProvider: () => computer, events: { githubApp: { appId: "4242", privateKey, webhookSecret: WEBHOOK_SECRET, apiUrl: GITHUB } } });
		front = started.base;
		pool = new pg.Pool({ connectionString: harness.database.runtimeUrl, max: 4 });
	}, 180_000);

	afterEach(() => {
		globalThis.fetch = realFetch;
	});

	afterAll(async () => {
		await pool?.end();
		await harness?.close();
	});

	/** Stand-ins for the provider's token endpoint and for GitHub, recording what they were asked; the rest passes through. */
	function fakeServices() {
		const seen = { refreshes: 0, tokenBodies: [] as unknown[], pulls: [] as Record<string, unknown>[] };
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input as RequestInfo, init);
			const url = new URL(request.url);
			if (url.href === "https://platform.claude.com/v1/oauth/token") {
				seen.refreshes++;
				await new Promise((resolve) => setTimeout(resolve, 50));
				return Response.json({ access_token: `fresh-access-${seen.refreshes}`, refresh_token: `fresh-refresh-${seen.refreshes}`, expires_in: 3600 });
			}
			if (url.href.startsWith(GITHUB)) {
				const path = url.href.slice(GITHUB.length);
				if (path === "/repos/ada/site/installation") return Response.json({ id: 77 });
				// The app's installations: one on the owner's GitHub account, one on an organization of theirs, one someone else's.
				if (path.startsWith("/app/installations?"))
					return Response.json([
						{ id: 88, account: { id: 9001, login: "ada", type: "User" } },
						{ id: 89, account: { id: 9001, login: "ada-org", type: "Organization" } },
						{ id: 90, account: { id: 5555, login: "bea", type: "User" } },
					]);
				if (path === "/app/installations/88") return Response.json({ account: { login: "ada", type: "User" }, repository_selection: "selected" });
				if (path === "/app/installations/77/access_tokens") {
					seen.tokenBodies.push(await request.json());
					return Response.json({ token: "ghs_test" });
				}
				if (path === "/repos/ada/site/pulls" && request.method === "POST") {
					expect(request.headers.get("authorization")).toBe("Bearer ghs_test");
					seen.pulls.push((await request.json()) as Record<string, unknown>);
					return Response.json({ html_url: "https://github.com/ada/site/pull/5", number: 5 }, { status: 201 });
				}
				return new Response("not found", { status: 404 });
			}
			return realFetch(input as RequestInfo, init);
		}) as typeof fetch;
		return seen;
	}

	/** A bot with a live run on ada/site (installation 77 is its account's), and a sign-in about to expire. */
	async function liveRun(name: string, runId: string) {
		await fetch(`${harness.models.url.replace(/\/v1$/, "")}/__script`, { method: "POST", body: JSON.stringify({ byBot: { [name]: "ok" } }) });
		const { client, accountId, bot } = await accountWithBot(front, name);
		await harness.database.query("INSERT INTO source_control_installations (installation_id, account_id) VALUES ('77', $1) ON CONFLICT DO NOTHING", [accountId]);
		const task = "Fix the footer link on the About page";
		const branch = branchFor(task, runId);
		await scopedDatabase(pool).account(accountId, async (sql) => {
			const card = await addCard(sql, accountId, bot.id, { type: "coding", runId, repo: "ada/site", task, state: "starting", branch, base: "main", startedAt: Date.now() });
			await insertCodingRun(sql, accountId, { id: runId, botId: bot.id, cardId: card.id, repo: "ada/site", base: "main", branch, task, provider: "anthropic", state: "starting", startedAt: Date.now() });
		});
		// A sign-in about to expire, so the first run to ask has it refreshed.
		await accountCredentials(scopedDatabase(pool), started.composition.kek, accountId).modify("anthropic", async () => ({ type: "oauth", access: "old-access", refresh: "old-refresh", expires: Date.now() + 60_000 }));
		const token = await signRunToken(started.composition.sessionSecret, { accountId, botId: bot.id, runId, providers: ["anthropic"] });
		return { client, accountId, bot, token };
	}

	const history = async (client: Browser, botId: string) => ((await (await client.post(`/api/bots/${botId}/history`, {})).json()) as { entries: Entry[] }).entries;
	/** The run's card as stored (the chat shows it once the bot's view is open). */
	const card = async (client: Browser, botId: string) => {
		const accountId = ((await (await client.get("/api/account")).json()) as { id: string }).id;
		const entry = (await scopedDatabase(pool).account(accountId, (sql) => hostEntries(sql, botId))).find((candidate) => candidate.kind === "card" && candidate.card.type === "coding");
		return entry?.kind === "card" ? (entry.card as { state: string; prUrl?: string; summary?: string; error?: string; prState?: string }) : undefined;
	};
	const report = (token: string, body: unknown) =>
		fetch(`${front}/api/coding/status`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });

	it("hands a live run one shared sign-in, refreshed once and never with its refresh token, and opens the pull request as the app", async () => {
		const seen = fakeServices();
		const { client, accountId, bot, token } = await liveRun("Coder", "code_aaaaaaaaaaaaaaaa");
		await fetch(`${harness.models.url.replace(/\/v1$/, "")}/__script`, { method: "POST", body: JSON.stringify({ forBot: { Coder: ["The pull request is open."] } }) });
		const ask = (provider: string, bearer = token) => fetch(`${front}/api/coding/credential`, { method: "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" }, body: JSON.stringify({ provider }) });

		// Five agents asking at once: one refresh.
		const answers = await Promise.all(Array.from({ length: 5 }, () => ask("anthropic")));
		expect(answers.map((response) => response.status)).toEqual([200, 200, 200, 200, 200]);
		const handed = (await answers[0]!.json()) as Record<string, unknown>;
		expect(handed).toMatchObject({ type: "oauth", access: "fresh-access-1" });
		expect(handed).not.toHaveProperty("refresh");
		expect(seen.refreshes).toBe(1);
		expect(JSON.stringify(await Promise.all(answers.slice(1).map((response) => response.json())))).not.toContain("refresh");
		// The rotated refresh token stays in the account's store, and the security log says a run was handed a sign-in.
		expect(await accountCredentials(scopedDatabase(pool), started.composition.kek, accountId).read("anthropic")).toMatchObject({ refresh: "fresh-refresh-1" });
		expect((await harness.database.query("SELECT 1 FROM security_events WHERE account_id = $1 AND kind = 'coding'", [accountId])).rowCount).toBe(5);

		// Only the run's own providers, and only with a genuine token.
		expect((await ask("openai")).status).toBe(403);
		expect((await ask("anthropic", "not-a-token")).status).toBe(401);
		// With no token at all it is a POST that is neither bearer nor from the site: refused before the route.
		expect((await fetch(`${front}/api/coding/credential`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "anthropic" }) })).status).toBe(403);

		expect((await report(token, { state: "running" })).status).toBe(200);
		expect((await card(client, bot.id))?.state).toBe("running");
		expect((await report(token, { state: "bogus" })).status).toBe(400);

		expect((await report(token, { state: "pushed", summary: "Pointed the footer link at /about." })).status).toBe(200);
		expect(await card(client, bot.id)).toMatchObject({ state: "opened", prUrl: "https://github.com/ada/site/pull/5", summary: "Pointed the footer link at /about." });
		// A token for this one repository, and a pull request that says who opened it.
		expect(seen.tokenBodies[0]).toMatchObject({ repositories: ["site"], permissions: { contents: "write", pull_requests: "write" } });
		expect(seen.pulls[0]).toMatchObject({ head: "knightcode/fix-the-footer-link-on-the-about-page-aaaaaa", base: "main", title: "Fix the footer link on the About page" });
		expect(String(seen.pulls[0]!.body)).toMatch(/Opened by Coder, a KnightCode bot, with KnightCode/);

		// The bot hears how it went and tells the owner; the note itself is not shown.
		await expect.poll(async () => (await history(client, bot.id)).some((entry) => entry.kind === "message" && entry.text === "The pull request is open."), { timeout: 30_000 }).toBe(true);
		expect(JSON.stringify(await history(client, bot.id))).not.toContain("coding-result");

		// Activity lists the coding task with how it ended.
		const runs = ((await (await client.post("/api/runs", { botId: bot.id })).json()) as { runs: Run[] }).runs;
		expect(runs).toMatchObject([{ id: "code_aaaaaaaaaaaaaaaa", title: "Coding task in ada/site: Fix the footer link on the About page", startedBy: "bot", status: "succeeded" }]);

		// GitHub says the pull request was closed: the card says so, but only for the installation of the bot's own account.
		const closed = async (installation: string) => {
			const body = JSON.stringify({
				action: "closed",
				installation: { id: Number(installation) },
				repository: { full_name: "ada/site" },
				pull_request: { number: 5, merged: false, body: seen.pulls[0]!.body, base: { ref: "main" }, user: { login: "app" } },
			});
			const response = await realFetch(`${front}/hooks/github`, {
				method: "POST",
				headers: { "x-github-event": "pull_request", "x-hub-signature-256": `sha256=${await hmacHex(WEBHOOK_SECRET, body)}`, "content-type": "application/json" },
				body,
			});
			expect(response.status).toBe(200);
		};
		await closed("88");
		expect(await card(client, bot.id)).not.toHaveProperty("prState");
		await closed("77");
		await expect.poll(async () => (await card(client, bot.id))?.prState, { timeout: 10_000 }).toBe("closed");

		// A finished run's token opens nothing, and a late report changes nothing.
		expect((await ask("anthropic")).status).toBe(401);
		expect((await report(token, { state: "failed", error: "late" })).status).toBe(401);
	}, 90_000);

	it("serves Settings > Coding: the providers a run can use, and only a signed-in provider's model as the coding model", async () => {
		fakeServices();
		const { client } = await liveRun("Settler", "code_dddddddddddddddd");
		const settings = (await (await client.get("/api/settings/coding")).json()) as CodingSettings;
		expect(settings).toMatchObject({ signedIn: ["anthropic"], githubLinked: false });
		expect(settings.model).toBeUndefined();
		// The fake provider is an API-key provider: refused.
		expect((await client.put("/api/settings/coding/model", { model: { provider: "fake", modelId: "fake-model" } })).status).toBe(400);
		const anthropic = ((await (await client.get("/api/models")).json()) as { models: { provider: string; modelId: string }[] }).models.find((model) => model.provider === "anthropic")!;
		const chosen = (await (await client.put("/api/settings/coding/model", { model: { provider: "anthropic", modelId: anthropic.modelId } })).json()) as CodingSettings;
		expect(chosen.model).toEqual({ provider: "anthropic", modelId: anthropic.modelId });
		expect(((await (await client.put("/api/settings/coding/model", { model: null })).json()) as CodingSettings).model).toBeUndefined();
	}, 60_000);

	it("finds the app installed on the owner's own GitHub account before they linked their GitHub sign-in", async () => {
		fakeServices();
		const { client, accountId } = await accountWithBot(front, "Linker");
		const installed = async () => (await harness.database.query<{ installation_id: string }>("SELECT installation_id FROM source_control_installations WHERE account_id = $1 ORDER BY installation_id", [accountId])).rows.map((row) => row.installation_id);
		// Not linked yet: nothing is looked up.
		expect(((await (await client.get("/api/settings/coding")).json()) as CodingSettings).installations).toEqual([]);
		expect(await installed()).toEqual([]);
		// Linked now: the installation on their own account is theirs; an organization's or another person's is not.
		await harness.database.query("INSERT INTO identities (provider, subject, account_id, email, created_at) VALUES ('github', '9001', $1, NULL, $2)", [accountId, Date.now()]);
		const settings = (await (await client.get("/api/settings/coding")).json()) as CodingSettings;
		expect(settings).toMatchObject({ githubLinked: true, installations: [{ id: "88", account: "ada", organization: false }] });
		expect(await installed()).toEqual(["88"]);
	}, 60_000);

	it("records a failed run's reason, and the owner's Stop ends a live one", async () => {
		fakeServices();
		const failed = await liveRun("Breaker", "code_bbbbbbbbbbbbbbbb");
		expect((await report(failed.token, { state: "failed", error: "Could not clone ada/site." })).status).toBe(200);
		expect(await card(failed.client, failed.bot.id)).toMatchObject({ state: "failed", error: "Could not clone ada/site." });
		const stopped = await liveRun("Stopper", "code_cccccccccccccccc");
		const answer = (await (await stopped.client.post("/api/runs/code_cccccccccccccccc/stop", {})).json()) as Run;
		expect(answer).toMatchObject({ id: "code_cccccccccccccccc", status: "stopped" });
		expect((await card(stopped.client, stopped.bot.id))?.state).toBe("stopped");
		// Stopped: its token opens nothing.
		expect((await report(stopped.token, { state: "running" })).status).toBe(401);
		const runs = ((await (await stopped.client.post("/api/runs", { botId: stopped.bot.id })).json()) as { runs: Run[] }).runs;
		expect(runs.map((run) => run.status)).toEqual(["stopped"]);
	}, 90_000);

	it("stops a run past its two hours, tells the bot, and lets its computer go", async () => {
		fakeServices();
		const { client, accountId, bot } = await liveRun("Overrunner", "code_ffffffffffffffff");
		const database = scopedDatabase(pool);
		const computers: BotComputersConfig = {
			pool,
			database,
			jobs: { add: async () => {}, remove: async () => {} },
			storage: started.composition.storage,
			kek: started.composition.kek,
			provider: () => computer,
		};
		// The run holds the account's computer, and started more than two hours ago.
		await database.account(accountId, (sql) => grantCredits(sql, accountId, 1_000, `grant-${crypto.randomUUID()}`));
		const held = await acquireComputer(computers, accountId, bot.id, "run", RUN_LIMIT_MS);
		if (!("holdId" in held)) throw new Error(`refused: ${held.refused}`);
		await database.account(accountId, async (sql) => {
			await setRunLease(sql, "code_ffffffffffffffff", held.holdId);
			await sql.query("UPDATE coding_runs SET started_at = $1 WHERE id = $2", [Date.now() - RUN_LIMIT_MS - 1_000, "code_ffffffffffffffff"]);
		});
		await checkCoding({ pool, database, kek: started.composition.kek, runner: () => started.api.runner, computers }, accountId, bot.id);
		expect(await card(client, bot.id)).toMatchObject({ state: "failed", error: "Stopped after two hours without finishing." });
		expect((await harness.database.query("SELECT 1 FROM computer_holds WHERE id = $1", [held.holdId])).rowCount).toBe(0);
		// The bot hears how it went.
		const told = async () => {
			const { requests } = (await (await fetch(`${harness.models.url.replace(/\/v1$/, "")}/__requests`)).json()) as { requests: { bot?: string; recent: string }[] };
			return requests.some((request) => request.bot === "Overrunner" && request.recent.includes("Stopped after two hours"));
		};
		await expect.poll(told, { timeout: 20_000 }).toBe(true);
	}, 90_000);
});
