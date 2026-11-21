// Webhooks (spec section 12): each routine can mint a URL with a secret, so Linear, Sentry, PagerDuty, Stripe and any
// service with outgoing webhooks can fire it. Only the secret's hash is stored; the URL is shown once, when minted.
// Copied from the Worker's routines/webhook.ts; its edge changed from D1 to `Sql`.
import type { Trigger } from "@knightcode/bots-protocol";
import type { Sql } from "@knightcode/bots-ports";
import { randomToken, sha256 } from "../auth/util.ts";
import { sameSignature } from "../channels/slack-events.ts";
import { asOutsideText, type TriggerEvent, type TriggerMatch } from "./triggers.ts";

/**
 * A new webhook for a routine: its id, and the secret URL to show the user once. A routine has one webhook URL:
 * minting again replaces it, and the old URL stops working (a leaked URL is rotated this way). Runs in the account's
 * scope.
 */
export async function mintWebhook(
	sql: Sql,
	input: { routineId: string; botId: string; accountId: string; origin: string },
): Promise<{ id: string; url: string }> {
	const id = `wh_${randomToken(9)
		.toLowerCase()
		.replace(/[^a-z0-9]/g, "")}`;
	const secret = randomToken(24);
	await sql.query("DELETE FROM routine_triggers WHERE routine_id = $1 AND kind = 'webhook'", [input.routineId]);
	await sql.query(
		"INSERT INTO routine_triggers (routine_id, bot_id, account_id, kind, route_key, secret_hash) VALUES ($1, $2, $3, 'webhook', $4, $5)",
		[input.routineId, input.botId, input.accountId, id, await sha256(secret)],
	);
	return { id, url: `${input.origin}/hooks/w/${id}/${secret}` };
}

/**
 * The event a webhook delivery carries, when its secret is the one minted (trust boundary: the hook). Runs in the
 * system scope: the URL names no account.
 */
export async function webhookEvent(
	sql: Sql,
	input: { id: string; secret: string; body: string; userAgent?: string },
): Promise<TriggerEvent | undefined> {
	const { rows } = await sql.query<{ secret_hash: string }>(
		"SELECT secret_hash FROM routine_triggers WHERE kind = 'webhook' AND route_key = $1",
		[input.id],
	);
	if (!rows[0] || !sameSignature(rows[0].secret_hash, await sha256(input.secret))) return undefined;
	return {
		kind: "webhook",
		routeKey: input.id,
		title: `Webhook ${input.id}`,
		text: asOutsideText(`a webhook (${input.userAgent ?? "unknown sender"})`, input.body.slice(0, 100_000)),
		fields: { id: input.id },
	};
}

export const webhookMatches: TriggerMatch<"webhook"> = (trigger: Extract<Trigger, { kind: "webhook" }>, event) =>
	!trigger.id || trigger.id === event.routeKey;
