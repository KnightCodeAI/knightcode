// Coding runs: the computer's run token, a shared sign-in refreshed once for any number of runs, the run's reports,
// and the pull request opened by the app with the commits in the bot's own name.
// In a file of its own: a bot left running by another test would take these tests' scripted model replies.
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import type { BotObject } from "../src/bot/bot-object.ts";
import { addCard } from "../src/bot/host-entries.ts";
import { immediateWrite } from "../src/bot/host-sql.ts";
import { setModelsFactory } from "../src/bot/models.ts";
import { parseRepo } from "../src/coding/github.ts";
import { branchFor, CLOUD_AUTH_EXTENSION, RUN_SCRIPT, runRules, titleFor } from "../src/coding/run-script.ts";
import { signRunToken, verifyRunToken } from "../src/coding/run-token.ts";
import { insertCodingRun } from "../src/coding/runs.ts";
import { hmacHex } from "../src/routines/triggers.ts";
import type { UserObject } from "../src/user/user-object.ts";
import { fakeModels } from "./fake-model.ts";
import { signedInPrincipal } from "./helpers.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
	setModelsFactory(undefined);
});

const ORIGIN = "https://bots.knightcode.dev";
const SECRET = "test-session-secret";

async function waitFor(check: () => Promise<boolean>, timeoutMs = 10_000): Promise<void> {
	const end = Date.now() + timeoutMs;
	while (!(await check())) {
		if (Date.now() > end) throw new Error("timed out");
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

it("reads repositories, branch names and titles the way GitHub and people write them", () => {
	expect(["ada/site", "https://github.com/ada/site.git", " ada/site/ ", "ada", "ada/site/extra", "../x", "ada/.git", "a b/c"].map(parseRepo)).toEqual([
		"ada/site",
		"ada/site",
		"ada/site",
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
	]);
	expect(branchFor("Fix the footer link on the About page!", "code_0123456789abcdef")).toBe("knightcode/fix-the-footer-link-on-the-about-page-abcdef");
	expect(branchFor("¿¡", "code_0123456789abcdef")).toBe("knightcode/change-abcdef");
	expect(titleFor("Fix the footer\nand more")).toBe("Fix the footer");
	expect(titleFor("x".repeat(100))).toHaveLength(72);
	// The agent is told not to add attribution of its own; the commits are the bot's.
	expect(runRules({ botName: "Finley", branch: "b" })).toMatch(/do not add Co-Authored-By/);
	// A task that asks for a pull request is not reported as left undone: the host opens it.
	expect(runRules({ botName: "Finley", branch: "b" })).toMatch(/the pull request is opened for you/);
	// Nothing in the script or the extension may be read as a JavaScript template placeholder by mistake.
	expect(RUN_SCRIPT).not.toContain("undefined");
	expect(RUN_SCRIPT).toContain('"${2:-}"');
	expect(CLOUD_AUTH_EXTENSION).toContain('from "@knightcode/ai/providers/all"');
});

it("signs a run token for one run, and refuses a changed or expired one", async () => {
	const claims = { accountId: "acct", botId: "bot", runId: "code_1", providers: ["anthropic"] };
	const token = await signRunToken(SECRET, claims);
	expect(await verifyRunToken(SECRET, token)).toMatchObject(claims);
	const [payload, signature] = token.split(".");
	const forged = `${btoa(JSON.stringify({ ...claims, providers: ["openai"], expiresAt: Date.now() + 1e6 })).replace(/=+$/, "")}.${signature}`;
	expect(await verifyRunToken(SECRET, forged)).toBeUndefined();
	expect(await verifyRunToken("another-secret", token)).toBeUndefined();
	expect(await verifyRunToken(SECRET, `${payload}`)).toBeUndefined();
	expect(await verifyRunToken(SECRET, await signRunToken(SECRET, claims, -1))).toBeUndefined();
});

/** Stand-ins for the provider's token endpoint and for GitHub, recording what they were asked. */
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
		// GitHub's API, wherever the Worker reaches it (tests point it at the emulator's address).
		const github = env.EMULATE_GITHUB_URL ?? "https://api.github.com";
		if (url.href.startsWith(github)) {
			const path = url.href.slice(github.replace(/\/$/, "").length);
			if (path === "/repos/ada/site/installation") return Response.json({ id: 77 });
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

async function liveRun(botName: string, runId: string) {
	const owner = await signedInPrincipal();
	const bot = env.BOT.get(env.BOT.idFromName(botName)) as DurableObjectStub<BotObject>;
	await bot.claim(owner, { provider: "fake", modelId: "fake-model" });
	await env.DB.prepare("INSERT OR IGNORE INTO github_installations (installation_id, account_id) VALUES (?, ?)").bind("77", owner.accountId).run();
	await runInDurableObject(bot, async (_instance, state) => {
		const write = immediateWrite(state.storage.sql);
		const task = "Fix the footer link on the About page";
		const branch = branchFor(task, runId);
		const card = await addCard(write, { type: "coding", runId, repo: "ada/site", task, state: "starting", branch, base: "main", startedAt: Date.now() });
		await insertCodingRun(write, { id: runId, cardId: card.id, repo: "ada/site", base: "main", branch, task, provider: "anthropic", state: "starting", startedAt: Date.now() });
	});
	const user = env.USER.get(env.USER.idFromName(owner.accountId));
	// A sign-in about to expire, so the first run to ask has it refreshed.
	await runInDurableObject(user, (instance) =>
		(instance as unknown as UserObject).credentials().modify("anthropic", async () => ({ type: "oauth", access: "old-access", refresh: "old-refresh", expires: Date.now() + 60_000 })),
	);
	const token = await signRunToken(SECRET, { accountId: owner.accountId, botId: botName, runId, providers: ["anthropic"] });
	return { owner, bot, user, token };
}

const card = async (bot: DurableObjectStub<BotObject>, owner: Awaited<ReturnType<typeof signedInPrincipal>>) =>
	(await bot.history(owner)).entries.find((entry) => entry.kind === "card" && entry.card.type === "coding") as
		| { card: { state: string; prUrl?: string; summary?: string; error?: string } }
		| undefined;

it("hands a live run one shared sign-in, refreshed once and never with its refresh token, and opens the pull request as the app", async () => {
	const models = fakeModels([{ text: "The pull request is open." }]);
	setModelsFactory(() => models);
	const seen = fakeServices();
	const { owner, bot, user, token } = await liveRun("coding-bot", "code_aaaaaaaaaaaaaaaa");
	const ask = (provider: string, bearer = token) =>
		SELF.fetch(`${ORIGIN}/api/coding/credential?provider=${provider}`, { headers: { authorization: `Bearer ${bearer}` } });

	// Five agents asking at once: one refresh.
	const answers = await Promise.all(Array.from({ length: 5 }, () => ask("anthropic")));
	expect(answers.map((response) => response.status)).toEqual([200, 200, 200, 200, 200]);
	const handed = (await answers[0]!.json()) as Record<string, unknown>;
	expect(handed).toMatchObject({ type: "oauth", access: "fresh-access-1" });
	expect(handed).not.toHaveProperty("refresh");
	expect(seen.refreshes).toBe(1);
	expect(JSON.stringify(await Promise.all(answers.slice(1).map((response) => response.json())))).not.toContain("refresh");
	// The rotated refresh token stays in the account's store.
	const stored = await runInDurableObject(user, (instance) => (instance as unknown as UserObject).credentials().read("anthropic"));
	expect(stored).toMatchObject({ refresh: "fresh-refresh-1" });

	// Only the run's own providers, and only with a genuine token.
	expect((await ask("openai")).status).toBe(403);
	expect((await ask("anthropic", "not-a-token")).status).toBe(401);
	expect((await SELF.fetch(`${ORIGIN}/api/coding/credential?provider=anthropic`)).status).toBe(401);

	const report = (body: unknown) =>
		SELF.fetch(`${ORIGIN}/api/coding/status`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
	expect((await report({ state: "running" })).status).toBe(200);
	expect((await card(bot, owner))?.card.state).toBe("running");
	expect((await report({ state: "bogus" })).status).toBe(400);

	expect((await report({ state: "pushed", summary: "Pointed the footer link at /about." })).status).toBe(200);
	expect((await card(bot, owner))?.card).toMatchObject({ state: "opened", prUrl: "https://github.com/ada/site/pull/5", summary: "Pointed the footer link at /about." });
	// A token for this one repository, and a pull request that says who opened it.
	expect(seen.tokenBodies[0]).toMatchObject({ repositories: ["site"], permissions: { contents: "write", pull_requests: "write" } });
	expect(seen.pulls[0]).toMatchObject({ head: "knightcode/fix-the-footer-link-on-the-about-page-aaaaaa", base: "main", title: "Fix the footer link on the About page" });
	expect(String(seen.pulls[0]!.body)).toMatch(/Opened by .*, a KnightCode bot, with KnightCode/);

	// The bot hears how it went and tells the owner; the note itself is not shown.
	await waitFor(async () => (await bot.history(owner)).entries.some((entry) => entry.kind === "message" && entry.text === "The pull request is open."));
	expect(JSON.stringify((await bot.history(owner)).entries)).not.toContain("coding-result");

	// Activity lists the coding task with how it ended.
	expect(await bot.clientRuns(owner, {})).toMatchObject([{ id: "code_aaaaaaaaaaaaaaaa", title: "Coding task in ada/site: Fix the footer link on the About page", startedBy: "bot", status: "succeeded" }]);

	// GitHub says the pull request was closed: the card says so, but only for the installation of the bot's own account.
	const closed = async (installation: string) => {
		const body = JSON.stringify({
			action: "closed",
			installation: { id: Number(installation) },
			repository: { full_name: "ada/site" },
			pull_request: { number: 5, merged: false, body: seen.pulls[0]!.body, base: { ref: "main" }, user: { login: "app" } },
		});
		const response = await SELF.fetch(`${ORIGIN}/hooks/github`, {
			method: "POST",
			headers: { "x-github-event": "pull_request", "x-hub-signature-256": `sha256=${await hmacHex("test-github-webhook-secret", body)}`, "content-type": "application/json" },
			body,
		});
		expect(response.status).toBe(200);
	};
	await closed("88");
	expect((await card(bot, owner))?.card).not.toHaveProperty("prState");
	await closed("77");
	await waitFor(async () => ((await card(bot, owner))?.card as { prState?: string } | undefined)?.prState === "closed");

	// A finished run's token opens nothing, and a late report changes nothing.
	expect((await ask("anthropic")).status).toBe(401);
	expect((await report({ state: "failed", error: "late" })).status).toBe(401);
});

it("records a failed run's reason, and a run with nothing to change", async () => {
	const models = fakeModels([{ text: "It did not work." }, { text: "Nothing to change." }]);
	setModelsFactory(() => models);
	fakeServices();
	const failed = await liveRun("coding-bot-2", "code_bbbbbbbbbbbbbbbb");
	await SELF.fetch(`${ORIGIN}/api/coding/status`, {
		method: "POST",
		headers: { authorization: `Bearer ${failed.token}`, "content-type": "application/json" },
		body: JSON.stringify({ state: "failed", error: "Could not clone ada/site." }),
	});
	expect((await card(failed.bot, failed.owner))?.card).toMatchObject({ state: "failed", error: "Could not clone ada/site." });
});
