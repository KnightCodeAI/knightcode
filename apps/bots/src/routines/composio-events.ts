// Events from apps connected through Composio (spec section 12), such as "new email" in the user's own Gmail.
// Composio posts them to our webhook signed with the project's webhook secret; the connected account says whose they
// are, and the account's UserObject registered the event with Composio in the first place (syncAppTriggers).
import type { Trigger } from "@knightcode/bots-protocol";
import type { Env } from "../env.ts";
import { asOutsideText, hmacHex, sameSignature, type TriggerAdapter, type TriggerEvent } from "./triggers.ts";

/** Composio's V3 payload, the version our subscription is created with. It names no toolkit: the connected account does. */
type ComposioV3 = {
	type?: string;
	metadata?: { trigger_slug?: string; connected_account_id?: string; trigger_id?: string };
	data?: unknown;
};

/** A long run of base64 or hex: an attachment or encoded body, unreadable to the owner and the bot alike. */
const ENCODED = /^[A-Za-z0-9+/_=-]{120,}$/;
/** A value that is HTML (a bank's alert mail is a table layout), not text that mentions a tag. */
const HTML = /<(?:html|body|table|div|p|br|td|span)\b[^>]*>/i;

/** HTML as its readable text: no tags, styles or scripts, entities decoded, whitespace collapsed. */
function htmlText(html: string): string {
	return html
		.replace(/<(style|script|head)\b[\s\S]*?<\/\1>/gi, " ")
		.replace(/<br\s*\/?>|<\/(?:p|div|tr|li|h\d)>/gi, "\n")
		.replace(/<[^>]+>/g, " ")
		.replace(/&nbsp;/g, " ")
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/[ \t]+/g, " ")
		.replace(/\s*\n\s*/g, "\n")
		.trim();
}

/**
 * An app event as the run shows it: "field: value" lines, one level of nesting deep ("preview.subject"), without
 * encoded data. Composio's raw payload (a Gmail message is its MIME tree with base64 parts) filled the chat otherwise.
 */
export function readableEvent(data: unknown): string {
	const lines: string[] = [];
	const add = (key: string, value: unknown, depth: number) => {
		if (value === null || value === undefined || value === "") return;
		if (typeof value === "string") {
			const text = HTML.test(value) ? htmlText(value) : value;
			if (!ENCODED.test(text) && text) lines.push(`${key}: ${text.length > 4000 ? `${text.slice(0, 4000)}…` : text}`);
		} else if (typeof value === "number" || typeof value === "boolean") lines.push(`${key}: ${value}`);
		else if (Array.isArray(value)) {
			if (value.length > 0 && value.every((item) => typeof item !== "object")) lines.push(`${key}: ${value.slice(0, 20).join(", ")}`);
		} else if (typeof value === "object" && depth < 1) for (const [child, inner] of Object.entries(value)) add(`${key}.${child}`, inner, depth + 1);
	};
	if (data && typeof data === "object" && !Array.isArray(data)) for (const [key, value] of Object.entries(data)) add(key, value, 0);
	return lines.join("\n");
}

/** Whose connected account this is, and which app it signs in to. */
const ownerOf = (env: Env, connectedAccount: string) =>
	env.DB.prepare("SELECT account_id, app_id FROM composio_accounts WHERE connected_account_id = ?").bind(connectedAccount).first<{ account_id: string; app_id: string }>();

export const composioAdapter: TriggerAdapter<"composio"> = {
	kind: "composio",
	async verify(request, env) {
		const secret = env.COMPOSIO_WEBHOOK_SECRET;
		const id = request.headers.get("webhook-id") ?? "";
		const timestamp = request.headers.get("webhook-timestamp") ?? "";
		const signature = request.headers.get("webhook-signature") ?? "";
		if (!secret || !id || !/^\d+$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return undefined;
		const raw = await request.text();
		// Standard Webhooks signing: base64 HMAC-SHA256 of "id.timestamp.body", "v1,<signature>", possibly several.
		const hex = await hmacHex(secret, `${id}.${timestamp}.${raw}`);
		const expected = btoa(String.fromCharCode(...(hex.match(/../g) ?? []).map((pair) => Number.parseInt(pair, 16))));
		if (!signature.split(" ").some((part) => sameSignature(part.replace(/^v1,/, ""), expected))) return undefined;
		const body = JSON.parse(raw) as ComposioV3;
		// Expiry and switch-off notices are not events for routines; `composioNotice` takes them.
		if (body.type !== "composio.trigger.message") return [];
		const { connected_account_id: account, trigger_slug } = body.metadata ?? {};
		const slug = trigger_slug?.toUpperCase();
		if (!account || !slug) {
			console.warn("composio webhook: a trigger message that is not the V3 shape was dropped");
			return [];
		}
		const owner = await ownerOf(env, account);
		if (!owner) return [];
		const result: TriggerEvent = {
			kind: "composio",
			routeKey: `${owner.account_id}:${owner.app_id.toLowerCase()}:${slug}`,
			title: await env.USER.get(env.USER.idFromName(owner.account_id)).appEventTitle(owner.app_id, slug),
			text: asOutsideText(owner.app_id, readableEvent(body.data)),
			fields: { event: slug },
		};
		return result;
	},
	matches(trigger: Extract<Trigger, { kind: "composio" }>, event) {
		return trigger.event.toUpperCase() === event.fields.event;
	},
};

/**
 * Composio's notices that an app's sign-in expired or that it turned an event off, handed to the owning account so the
 * owner hears about it. Called only with a body whose signature `verify` accepted.
 */
export async function composioNotice(env: Env, body: unknown): Promise<void> {
	const event = body as { type?: string; metadata?: Record<string, unknown>; data?: Record<string, unknown> };
	const kind = event.type === "composio.connected_account.expired" ? "expired" : event.type === "composio.trigger.disabled" ? "disabled" : undefined;
	if (!kind) return;
	// Composio documents no payload for these two, so the ids are read from wherever a V3 body may carry them.
	const text = (...values: unknown[]) => values.find((value): value is string => typeof value === "string" && value.length > 0);
	const { metadata = {}, data = {} } = event;
	const account = text(metadata.connected_account_id, data.connected_account_id, kind === "expired" ? data.id : undefined);
	if (!account) return console.warn(`composio webhook: a ${kind} notice named no connected account`);
	const owner = await ownerOf(env, account);
	if (!owner) return;
	const slug = text(metadata.trigger_slug, data.trigger_slug, data.trigger_name)?.toUpperCase();
	await env.USER.get(env.USER.idFromName(owner.account_id)).appTriggerNotice({ kind, appId: owner.app_id, connectedAccountId: account, ...(slug ? { slug } : {}) });
}
