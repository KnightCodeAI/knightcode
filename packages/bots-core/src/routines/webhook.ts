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

/** The headers a sender names its delivery with: a retry of the same delivery sends the same id. */
export const DELIVERY_HEADERS = [
	"webhook-id",
	"svix-id",
	"x-github-delivery",
	"x-gitlab-event-uuid",
	"x-delivery-id",
	"idempotency-key",
] as const;
/** The headers a sender names its event type with, before the body's own `type`. */
export const EVENT_HEADERS = ["x-github-event", "x-gitlab-event", "x-event-type", "x-event-key"] as const;

/** How many of a body's values a trigger's filters can read, and how deep. */
const LEAVES_MAX = 300;
const DEPTH_MAX = 8;
const VALUE_MAX = 500;

/** A body's scalar values by dotted path (`data.items.0.id`), as text, for the filters; bounded. */
function leaves(value: unknown, path = "", out: Record<string, string> = {}, depth = 0): Record<string, string> {
	if (Object.keys(out).length >= LEAVES_MAX) return out;
	if (value === null || typeof value !== "object") {
		if (path) out[path] = String(value).slice(0, VALUE_MAX);
		return out;
	}
	if (depth >= DEPTH_MAX) return out;
	for (const [key, inner] of Object.entries(value as Record<string, unknown>))
		leaves(inner, path ? `${path}.${key}` : key, out, depth + 1);
	return out;
}

/** A filter's path as the event's fields key it: `data.environment`, `$.data.environment` and `/data/environment` alike. */
export function filterPath(path: string): string {
	const trimmed = path.trim();
	if (trimmed.startsWith("/"))
		return trimmed
			.slice(1)
			.split("/")
			.map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"))
			.join(".");
	return trimmed.replace(/^\$\.?/, "");
}

const FIELD = "f:";

/**
 * The event a webhook delivery carries, when its secret is the one minted (trust boundary: the hook). Runs in the
 * system scope: the URL names no account. `headers` are the request's, lower-cased.
 */
export async function webhookEvent(
	sql: Sql,
	input: { id: string; secret: string; body: string; userAgent?: string; headers?: Record<string, string | undefined> },
): Promise<TriggerEvent | undefined> {
	const { rows } = await sql.query<{ secret_hash: string }>(
		"SELECT secret_hash FROM routine_triggers WHERE kind = 'webhook' AND route_key = $1",
		[input.id],
	);
	if (!rows[0] || !sameSignature(rows[0].secret_hash, await sha256(input.secret))) return undefined;
	return webhookEventOf(input);
}

/** The event a webhook body makes (also the owner's test event, which no sender signs). */
export function webhookEventOf(input: {
	id: string;
	body: string;
	userAgent?: string;
	headers?: Record<string, string | undefined>;
	sender?: string;
}): TriggerEvent {
	const headers = input.headers ?? {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(input.body);
	} catch {
		// Not JSON: no type or values from the body; the bot still reads it as text.
	}
	const body = parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
	const named = (value: unknown) =>
		typeof value === "string" && value.trim() ? value.trim().slice(0, 256) : undefined;
	const type =
		EVENT_HEADERS.map((name) => named(headers[name])).find(Boolean) ??
		named(body?.type) ??
		named(body?.event) ??
		named(body?.event_type) ??
		named(body?.eventType);
	const delivery = DELIVERY_HEADERS.map((name) => named(headers[name])).find(Boolean);
	const values = body ? leaves(body) : {};
	return {
		kind: "webhook",
		routeKey: input.id,
		title: type ? `Webhook ${input.id}: ${type}` : `Webhook ${input.id}`,
		text: asOutsideText(
			input.sender ?? `a webhook (${input.userAgent ?? "unknown sender"})`,
			input.body.slice(0, 100_000),
		),
		fields: {
			id: input.id,
			...(type ? { type } : {}),
			...(delivery ? { delivery } : {}),
			...Object.fromEntries(Object.entries(values).map(([path, value]) => [`${FIELD}${path}`, value])),
		},
	};
}

/** The event as a run keeps it: the body's values were only for the filters (the bot reads the body itself). */
export function withoutBodyValues(event: TriggerEvent): TriggerEvent {
	if (event.kind !== "webhook") return event;
	return {
		...event,
		fields: Object.fromEntries(Object.entries(event.fields).filter(([key]) => !key.startsWith(FIELD))),
	};
}

/** Why a webhook trigger does not take an event (its type, or a filter), or undefined when it does. */
export function webhookSkip(trigger: Extract<Trigger, { kind: "webhook" }>, event: TriggerEvent): string | undefined {
	if (trigger.id && trigger.id !== event.routeKey) return "it is another routine's webhook";
	if (trigger.eventType && trigger.eventType !== event.fields.type)
		return event.fields.type
			? `its type is "${event.fields.type}", and the routine takes only "${trigger.eventType}"`
			: `it names no type, and the routine takes only "${trigger.eventType}"`;
	for (const filter of trigger.filters ?? []) {
		const path = filterPath(filter.path);
		const value = event.fields[`${FIELD}${path}`];
		if (value !== filter.equals)
			return value === undefined
				? `it has no ${path}, and the routine takes only ${path} = ${filter.equals}`
				: `its ${path} is "${value}", and the routine takes only ${path} = ${filter.equals}`;
	}
	return undefined;
}

export const webhookMatches: TriggerMatch<"webhook"> = (trigger: Extract<Trigger, { kind: "webhook" }>, event) =>
	webhookSkip(trigger, event) === undefined;
