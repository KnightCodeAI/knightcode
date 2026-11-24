// The source-control/github provider: posting as the "KnightCode Bots" GitHub App, with an installation token minted
// from the app's JWT, never as the user. Copied from the Worker's routines/github-app.ts (appJwt, commentAsApp); the
// app's settings became one argument instead of separate fields. Coding runs' calls follow (from coding/github.ts).
import { createPrivateKey } from "node:crypto";

/** The app (GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, GITHUB_APP_WEBHOOK_SECRET), and in tests the emulator's API. */
export interface GithubAppConfig {
	appId: string;
	privateKey: string;
	webhookSecret?: string;
	apiUrl?: string;
}

const b64url = (bytes: Uint8Array) =>
	btoa(String.fromCharCode(...bytes))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");

/**
 * The app's JWT (RS256), good for nine minutes. The private key may be PKCS#1, as GitHub hands it out ("BEGIN RSA
 * PRIVATE KEY"), or PKCS#8 ("BEGIN PRIVATE KEY"); Web Crypto takes only PKCS#8, so it is converted first.
 */
export async function appJwt(appId: string, privateKeyPem: string, now = Date.now()): Promise<string> {
	const der = new Uint8Array(createPrivateKey(privateKeyPem).export({ type: "pkcs8", format: "der" }));
	const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, [
		"sign",
	]);
	const seconds = Math.floor(now / 1000);
	const encode = (value: object) => b64url(new TextEncoder().encode(JSON.stringify(value)));
	const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iat: seconds - 60, exp: seconds + 540, iss: appId })}`;
	const signature = new Uint8Array(
		await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned)),
	);
	return `${unsigned}.${b64url(signature)}`;
}

/** Posts `body` on an issue or pull request as the app, through `installationId`. Throws when GitHub refuses. */
export async function commentAsApp(
	app: GithubAppConfig,
	input: { installationId: string; repo: string; number: number; body: string },
): Promise<{ id: number }> {
	const api = app.apiUrl ?? "https://api.github.com";
	const headers = { accept: "application/vnd.github+json", "user-agent": "knightcode-bots" };
	const tokenResponse = await fetch(`${api}/app/installations/${input.installationId}/access_tokens`, {
		method: "POST",
		headers: { ...headers, authorization: `Bearer ${await appJwt(app.appId, app.privateKey)}` },
	});
	if (!tokenResponse.ok) throw new Error(`GitHub refused the installation token (${tokenResponse.status})`);
	const { token } = (await tokenResponse.json()) as { token: string };
	const response = await fetch(`${api}/repos/${input.repo}/issues/${input.number}/comments`, {
		method: "POST",
		headers: { ...headers, authorization: `Bearer ${token}`, "content-type": "application/json" },
		body: JSON.stringify({ body: input.body }),
	});
	if (!response.ok) throw new Error(`GitHub refused the comment (${response.status})`);
	return (await response.json()) as { id: number };
}

// Coding runs: only repositories the owner installed the app on, a token limited to the one repository with contents
// and pull-request rights, and the pull request opened by the app. Copied from the Worker's coding/github.ts; the
// installation's owner is checked by the caller's `owns`.

/** GitHub said no, in a sentence for the bot or the owner. */
export class GitHubRefused extends Error {
	constructor(message: string) {
		super(message);
		this.name = "GitHubRefused";
	}
}

const HEADERS = {
	accept: "application/vnd.github+json",
	"user-agent": "knightcode-bots",
	"x-github-api-version": "2022-11-28",
};
const apiOf = (app: GithubAppConfig | undefined) => app?.apiUrl ?? "https://api.github.com";

async function asApp(app: GithubAppConfig | undefined): Promise<Record<string, string>> {
	if (!app) throw new GitHubRefused("The KnightCode Bots GitHub App is not set up on this server.");
	return { ...HEADERS, authorization: `Bearer ${await appJwt(app.appId, app.privateKey)}` };
}

// ponytail: one page per process for an hour; the app's page never changes in practice.
let appPage: { at: number; url: string } | undefined;
/** The app's page on GitHub (install from there), kept for an hour; undefined when this server has no app. */
export async function appUrl(app: GithubAppConfig | undefined): Promise<string | undefined> {
	if (!app) return undefined;
	if (appPage && Date.now() - appPage.at < 60 * 60_000) return appPage.url;
	const response = await fetch(`${apiOf(app)}/app`, { headers: await asApp(app) });
	if (!response.ok) return undefined;
	const { html_url } = (await response.json()) as { html_url: string };
	appPage = { at: Date.now(), url: html_url };
	return html_url;
}

/** What GitHub says about one installation: whose it is, and which repositories it covers. */
export async function installationDetails(app: GithubAppConfig | undefined, id: string) {
	const response = await fetch(`${apiOf(app)}/app/installations/${id}`, { headers: await asApp(app) });
	if (!response.ok) return undefined;
	const body = (await response.json()) as {
		account?: { login?: string; type?: string };
		repository_selection?: string;
		html_url?: string;
	};
	const organization = body.account?.type === "Organization";
	const account = body.account?.login ?? "";
	return {
		id,
		account,
		organization,
		repositories: body.repository_selection === "all" ? ("all" as const) : ("selected" as const),
		manageUrl:
			body.html_url ??
			(organization
				? `https://github.com/organizations/${account}/settings/installations/${id}`
				: `https://github.com/settings/installations/${id}`),
	};
}

/**
 * The app's installations on the personal GitHub account `githubUserId` (a GitHub sign-in's subject), for an owner who
 * installed the app before linking that sign-in, when the installation's own event could not name their account. An
 * organization's installation is never matched this way: a sign-in does not show who manages the organization.
 */
export async function userInstallations(app: GithubAppConfig | undefined, githubUserId: string): Promise<string[]> {
	if (!app) return [];
	const response = await fetch(`${apiOf(app)}/app/installations?per_page=100`, { headers: await asApp(app) });
	if (!response.ok) return [];
	const list = (await response.json()) as { id: number; account?: { id?: number; type?: string } }[];
	return list
		.filter((item) => item.account?.type === "User" && String(item.account.id) === githubUserId)
		.map((item) => String(item.id));
}

/** The app's installation on `repo`, when `owns` says it is this account's; refused otherwise. */
export async function installationFor(
	app: GithubAppConfig | undefined,
	repo: string,
	owns: (installationId: string) => Promise<boolean>,
): Promise<string> {
	const response = await fetch(`${apiOf(app)}/repos/${repo}/installation`, { headers: await asApp(app) });
	if (response.status === 404)
		throw new GitHubRefused(
			`The KnightCode Bots GitHub App is not installed on ${repo}. The owner adds it in Settings > Coding (Add GitHub App) and picks that repository.`,
		);
	if (!response.ok) throw new GitHubRefused(`GitHub did not say who can reach ${repo} (${response.status}).`);
	const { id } = (await response.json()) as { id: number };
	if (!(await owns(String(id)))) throw new GitHubRefused(`${repo} is installed for another KnightCode account.`);
	return String(id);
}

/** A token for `repo` alone: read and write its contents and pull requests, for about an hour. */
export async function repoToken(
	app: GithubAppConfig | undefined,
	installationId: string,
	repo: string,
): Promise<string> {
	const response = await fetch(`${apiOf(app)}/app/installations/${installationId}/access_tokens`, {
		method: "POST",
		headers: { ...(await asApp(app)), "content-type": "application/json" },
		body: JSON.stringify({
			repositories: [repo.split("/")[1]],
			permissions: { contents: "write", pull_requests: "write", metadata: "read" },
		}),
	});
	if (response.status === 422)
		throw new GitHubRefused(
			"The KnightCode Bots GitHub App needs Contents and Pull requests write permission. The owner grants it in the app's settings.",
		);
	if (!response.ok) throw new GitHubRefused(`GitHub refused a token for ${repo} (${response.status}).`);
	return ((await response.json()) as { token: string }).token;
}

/** The repository's default branch. */
export async function defaultBranch(app: GithubAppConfig | undefined, token: string, repo: string): Promise<string> {
	const response = await fetch(`${apiOf(app)}/repos/${repo}`, {
		headers: { ...HEADERS, authorization: `Bearer ${token}` },
	});
	if (!response.ok) throw new GitHubRefused(`GitHub did not show ${repo} (${response.status}).`);
	return ((await response.json()) as { default_branch: string }).default_branch;
}

/** Opens a pull request with the repository's token; the app is its author. */
export async function openPullRequest(
	app: GithubAppConfig | undefined,
	token: string,
	repo: string,
	pull: { title: string; body: string; head: string; base: string },
): Promise<{ url: string; number: number }> {
	const response = await fetch(`${apiOf(app)}/repos/${repo}/pulls`, {
		method: "POST",
		headers: { ...HEADERS, authorization: `Bearer ${token}`, "content-type": "application/json" },
		body: JSON.stringify({ ...pull, maintainer_can_modify: true }),
	});
	if (!response.ok)
		throw new GitHubRefused(
			`GitHub refused the pull request (${response.status}): ${(await response.text()).slice(0, 300)}`,
		);
	const created = (await response.json()) as { html_url: string; number: number };
	return { url: created.html_url, number: created.number };
}
