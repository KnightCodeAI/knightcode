// The two routes a coding run on the computer calls, with its run token instead of a session: a fresh sign-in for one
// of its providers, and its progress. Both work only while the run is live in its bot.
import type { Env } from "../env.ts";
import { bearer, verifyRunToken } from "./run-token.ts";

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const STATES = new Set(["running", "pushed", "no_changes", "failed"]);

async function liveRun(request: Request, env: Env) {
	const token = bearer(request);
	const claims = token ? await verifyRunToken(env.SESSION_SECRET, token) : undefined;
	if (!claims) return undefined;
	const bot = env.BOT.get(env.BOT.idFromName(claims.botId));
	return (await bot.codingRunLive(claims.accountId, claims.runId)) ? { claims, bot } : undefined;
}

/** GET /api/coding/credential?provider=<id> */
export async function codingCredential(request: Request, env: Env): Promise<Response> {
	const run = await liveRun(request, env);
	if (!run) return json({ error: "unauthorized" }, 401);
	const provider = new URL(request.url).searchParams.get("provider") ?? "";
	if (!run.claims.providers.includes(provider)) return json({ error: "forbidden" }, 403);
	try {
		return json(await env.USER.get(env.USER.idFromName(run.claims.accountId)).codingCredential(provider));
	} catch (error) {
		console.error("coding credential", error);
		return json({ error: "unavailable" }, 409);
	}
}

/** POST /api/coding/status */
export async function codingStatus(request: Request, env: Env): Promise<Response> {
	const run = await liveRun(request, env);
	if (!run) return json({ error: "unauthorized" }, 401);
	const body = (await request.json().catch(() => undefined)) as { state?: unknown; summary?: unknown; error?: unknown; title?: unknown } | undefined;
	if (!body || typeof body.state !== "string" || !STATES.has(body.state)) return json({ error: "bad_request" }, 400);
	const text = (value: unknown, max: number) => (typeof value === "string" && value ? value.slice(-max) : undefined);
	await run.bot.codingStatus(run.claims.accountId, run.claims.runId, {
		state: body.state as "running" | "pushed" | "no_changes" | "failed",
		...(text(body.summary, 8000) ? { summary: text(body.summary, 8000) } : {}),
		...(text(body.error, 3000) ? { error: text(body.error, 3000) } : {}),
		...(text(body.title, 200) ? { title: text(body.title, 200) } : {}),
	});
	return json({ ok: true });
}
