// The source-control/github provider: posting as the "KnightCode Bots" GitHub App, with an installation token minted
// from the app's JWT, never as the user. Copied from the Worker's routines/github-app.ts (appJwt, commentAsApp); the
// app's settings became one argument instead of separate fields.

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

/** The app's JWT (RS256 over a PKCS#8 private key), good for nine minutes. */
export async function appJwt(appId: string, privateKeyPem: string, now = Date.now()): Promise<string> {
	const der = Uint8Array.from(atob(privateKeyPem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "")), (c) =>
		c.charCodeAt(0),
	);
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
