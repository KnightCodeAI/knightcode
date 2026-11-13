// GitHub for coding runs, as the KnightCode Bots GitHub App: only repositories the owner installed the app on, a token
// limited to the one repository with contents and pull-request rights, and the pull request opened by the app. The
// commits themselves carry the bot's own name and address.
import { appJwt } from "../routines/github-app.ts";

export interface GitHubAppEnv {
	DB: D1Database;
	GITHUB_APP_ID?: string;
	GITHUB_APP_PRIVATE_KEY?: string;
	EMULATE_GITHUB_URL?: string;
}

export class GitHubRefused extends Error {
	constructor(message: string) {
		super(message);
		this.name = "GitHubRefused";
	}
}

/** "owner/name" in GitHub's own spelling rules; anything else is refused before a request is made. */
export function parseRepo(raw: string): string | undefined {
	const repo = raw
		.trim()
		.replace(/^https:\/\/github\.com\//i, "")
		.replace(/\.git$/i, "")
		.replace(/\/+$/, "");
	return /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(repo) && !repo.split("/")[1]!.startsWith(".") ? repo : undefined;
}

const api = (env: GitHubAppEnv) => env.EMULATE_GITHUB_URL ?? "https://api.github.com";
const HEADERS = { accept: "application/vnd.github+json", "user-agent": "knightcode-bots", "x-github-api-version": "2022-11-28" };

async function asApp(env: GitHubAppEnv): Promise<Record<string, string>> {
	if (!env.GITHUB_APP_ID || !env.GITHUB_APP_PRIVATE_KEY) throw new GitHubRefused("The KnightCode Bots GitHub App is not set up on this server.");
	return { ...HEADERS, authorization: `Bearer ${await appJwt(env.GITHUB_APP_ID, env.GITHUB_APP_PRIVATE_KEY)}` };
}

let appPage: { at: number; url: string } | undefined;
/** The app's page on GitHub (install from there), kept for an hour; undefined when this server has no app. */
export async function appUrl(env: GitHubAppEnv): Promise<string | undefined> {
	if (!env.GITHUB_APP_ID || !env.GITHUB_APP_PRIVATE_KEY) return undefined;
	if (appPage && Date.now() - appPage.at < 60 * 60_000) return appPage.url;
	const response = await fetch(`${api(env)}/app`, { headers: await asApp(env) });
	if (!response.ok) return undefined;
	const { html_url } = (await response.json()) as { html_url: string };
	appPage = { at: Date.now(), url: html_url };
	return html_url;
}

/** What GitHub says about one installation: whose it is, and which repositories it covers. */
export async function installationDetails(env: GitHubAppEnv, id: string) {
	const response = await fetch(`${api(env)}/app/installations/${id}`, { headers: await asApp(env) });
	if (!response.ok) return undefined;
	const body = (await response.json()) as { account?: { login?: string; type?: string }; repository_selection?: string; html_url?: string };
	const organization = body.account?.type === "Organization";
	const account = body.account?.login ?? "";
	return {
		id,
		account,
		organization,
		repositories: body.repository_selection === "all" ? ("all" as const) : ("selected" as const),
		manageUrl: body.html_url ?? (organization ? `https://github.com/organizations/${account}/settings/installations/${id}` : `https://github.com/settings/installations/${id}`),
	};
}

/** The app's installation on `repo`, when it belongs to this account; refused otherwise. */
export async function installationFor(env: GitHubAppEnv, accountId: string, repo: string): Promise<string> {
	const response = await fetch(`${api(env)}/repos/${repo}/installation`, { headers: await asApp(env) });
	if (response.status === 404)
		throw new GitHubRefused(`The KnightCode Bots GitHub App is not installed on ${repo}. The owner adds it in Settings > Coding (Add GitHub App) and picks that repository.`);
	if (!response.ok) throw new GitHubRefused(`GitHub did not say who can reach ${repo} (${response.status}).`);
	const { id } = (await response.json()) as { id: number };
	const mine = await env.DB.prepare("SELECT 1 AS hit FROM github_installations WHERE installation_id = ? AND account_id = ?").bind(String(id), accountId).first();
	if (!mine) throw new GitHubRefused(`${repo} is installed for another KnightCode account.`);
	return String(id);
}

/** A token for `repo` alone: read and write its contents and pull requests, for about an hour. */
export async function repoToken(env: GitHubAppEnv, installationId: string, repo: string): Promise<string> {
	const response = await fetch(`${api(env)}/app/installations/${installationId}/access_tokens`, {
		method: "POST",
		headers: { ...(await asApp(env)), "content-type": "application/json" },
		body: JSON.stringify({ repositories: [repo.split("/")[1]], permissions: { contents: "write", pull_requests: "write", metadata: "read" } }),
	});
	if (response.status === 422)
		throw new GitHubRefused("The KnightCode Bots GitHub App needs Contents and Pull requests write permission. The owner grants it in the app's settings.");
	if (!response.ok) throw new GitHubRefused(`GitHub refused a token for ${repo} (${response.status}).`);
	return ((await response.json()) as { token: string }).token;
}

export async function defaultBranch(env: GitHubAppEnv, token: string, repo: string): Promise<string> {
	const response = await fetch(`${api(env)}/repos/${repo}`, { headers: { ...HEADERS, authorization: `Bearer ${token}` } });
	if (!response.ok) throw new GitHubRefused(`GitHub did not show ${repo} (${response.status}).`);
	return ((await response.json()) as { default_branch: string }).default_branch;
}

export async function openPullRequest(
	env: GitHubAppEnv,
	token: string,
	repo: string,
	pull: { title: string; body: string; head: string; base: string },
): Promise<{ url: string; number: number }> {
	const response = await fetch(`${api(env)}/repos/${repo}/pulls`, {
		method: "POST",
		headers: { ...HEADERS, authorization: `Bearer ${token}`, "content-type": "application/json" },
		body: JSON.stringify({ ...pull, maintainer_can_modify: true }),
	});
	if (!response.ok) throw new GitHubRefused(`GitHub refused the pull request (${response.status}): ${(await response.text()).slice(0, 300)}`);
	const created = (await response.json()) as { html_url: string; number: number };
	return { url: created.html_url, number: created.number };
}
