// The token a coding run on the computer carries: it may fetch the sign-ins of the providers named in it and report
// the run's progress, for that one run only, until it expires. Signed, stateless; the bot object also checks that the
// run is still going, so a finished or stopped run's token is useless at once. Copied from the Worker's
// coding/run-token.ts unchanged.
import { base64url, fromBase64url, hmac, hmacVerify } from "../auth/util.ts";

export interface RunClaims {
	accountId: string;
	botId: string;
	runId: string;
	/** Providers whose sign-in the run may use. */
	providers: string[];
	expiresAt: number;
}

/** Longer than any run lasts (they are stopped at two hours). */
export const RUN_TOKEN_TTL_MS = 3 * 60 * 60_000;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const PREFIX = "coding-run:";

export async function signRunToken(
	secret: string,
	claims: Omit<RunClaims, "expiresAt">,
	ttlMs = RUN_TOKEN_TTL_MS,
): Promise<string> {
	const payload = base64url(
		encoder.encode(JSON.stringify({ ...claims, expiresAt: Date.now() + ttlMs } satisfies RunClaims)),
	);
	return `${payload}.${await hmac(secret, `${PREFIX}${payload}`)}`;
}

/** The claims of a genuine, unexpired token; undefined for anything else. */
export async function verifyRunToken(secret: string, token: string): Promise<RunClaims | undefined> {
	const [payload, signature, extra] = token.split(".");
	if (!payload || !signature || extra !== undefined) return undefined;
	if (!(await hmacVerify(secret, `${PREFIX}${payload}`, signature))) return undefined;
	try {
		const claims = JSON.parse(decoder.decode(fromBase64url(payload))) as RunClaims;
		return claims.expiresAt > Date.now() ? claims : undefined;
	} catch {
		return undefined;
	}
}

/** The bearer token of a request, if it has one. */
export const bearer = (request: Request) => /^Bearer (\S+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
