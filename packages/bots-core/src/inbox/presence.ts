// Presence and held pushes (spec section 15): while the user is active in the desktop or web app, pushes wait; once
// they are away, everything held goes out as one push. Each bot notifies when it finishes, when it needs input, or
// never; the body carries only the preview the user allowed. Copied from the Worker's push/presence.ts; its edge
// changed from the user object's SQLite to `Sql` in the account's scope, `active_until` and `push_preview` becoming
// account documents.
import type { Sql } from "@knightcode/bots-ports";
import { readDoc, writeDoc } from "../account/docs.ts";
import type { PushPayload, PushSubscription } from "./web-push.ts";

/** How long one sign of activity keeps the user "active". */
export const ACTIVE_MS = 60_000;
const PREVIEW_CHARS = 80;

export type NotifyLevel = "finish" | "input" | "never";

export interface Notice {
	botId: string;
	botName: string;
	kind: "finish" | "input";
	level: NotifyLevel;
	/** The text a preview would show (a reply, or what the bot needs). */
	text?: string;
}

export const activeUntil = (sql: Sql, accountId: string) => readDoc<number>(sql, accountId, "active_until", () => 0);
export const isActive = async (sql: Sql, accountId: string, now: number) => (await activeUntil(sql, accountId)) > now;

/** Records activity (or that the user left); returns when the user turns away if nothing else happens. */
export async function markPresence(sql: Sql, accountId: string, active: boolean, now: number): Promise<number> {
	return writeDoc(sql, accountId, "active_until", active ? now + ACTIVE_MS : 0);
}

export const previewsAllowed = async (sql: Sql, accountId: string) =>
	(await readDoc<string>(sql, accountId, "push_preview", () => "off")) === "on";
export const setPreviewsAllowed = (sql: Sql, accountId: string, allowed: boolean) =>
	writeDoc(sql, accountId, "push_preview", allowed ? "on" : "off");

/** The push a notice becomes, or nothing when the bot's setting says not to notify. */
export function pushFor(notice: Notice, previews: boolean): PushPayload | undefined {
	if (notice.level === "never" || (notice.level === "input" && notice.kind !== "input")) return undefined;
	const fallback = notice.kind === "input" ? "Needs your input" : "Finished";
	const text = previews && notice.text ? notice.text.replace(/\s+/g, " ").trim() : "";
	const body = text ? (text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS - 1)}…` : text) : fallback;
	return { title: notice.botName, body, path: `/bots/${encodeURIComponent(notice.botId)}`, tag: notice.botId };
}

export async function hold(sql: Sql, accountId: string, push: PushPayload): Promise<void> {
	await sql.query("INSERT INTO held_pushes (account_id, title, body, path, tag) VALUES ($1, $2, $3, $4, $5)", [
		accountId,
		push.title,
		push.body ?? null,
		push.path ?? null,
		push.tag ?? null,
	]);
}

/** Everything held, as one push (and the queue emptied); nothing when nothing is held. */
export async function takeHeld(sql: Sql): Promise<PushPayload | undefined> {
	const { rows: taken } = await sql.query<{
		seq: string;
		title: string;
		body: string | null;
		path: string | null;
		tag: string | null;
	}>("DELETE FROM held_pushes RETURNING seq, title, body, path, tag");
	const rows = taken.sort((a, b) => Number(a.seq) - Number(b.seq));
	if (rows.length === 0) return undefined;
	if (rows.length === 1) {
		const [row] = rows;
		return {
			title: row!.title,
			...(row!.body ? { body: row!.body } : {}),
			...(row!.path ? { path: row!.path } : {}),
			...(row!.tag ? { tag: row!.tag } : {}),
		};
	}
	const bots = new Set(rows.map((row) => row.title));
	return {
		title: "KnightCode Bots",
		body: `${rows.length} updates from ${bots.size === 1 ? [...bots][0] : `${bots.size} bots`}`,
		path: "/inbox",
		tag: "held",
	};
}

export async function addSubscription(
	sql: Sql,
	accountId: string,
	subscription: PushSubscription,
	now = Date.now(),
): Promise<void> {
	// Wire input: the browser's subscription as the client sent it.
	const url = new URL(subscription.endpoint);
	if (url.protocol !== "https:") throw new Error("a push endpoint is https");
	if (!subscription.keys?.p256dh || !subscription.keys?.auth) throw new Error("a push subscription has keys");
	await sql.query(
		`INSERT INTO push_subscriptions (account_id, endpoint, p256dh, auth, created_at) VALUES ($1, $2, $3, $4, $5)
		 ON CONFLICT (account_id, endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, created_at = excluded.created_at`,
		[accountId, subscription.endpoint, subscription.keys.p256dh, subscription.keys.auth, now],
	);
}

export const removeSubscription = async (sql: Sql, endpoint: string) =>
	void (await sql.query("DELETE FROM push_subscriptions WHERE endpoint = $1", [endpoint]));

export const subscriptions = async (sql: Sql): Promise<PushSubscription[]> =>
	(
		await sql.query<{ endpoint: string; p256dh: string; auth: string }>(
			"SELECT endpoint, p256dh, auth FROM push_subscriptions",
		)
	).rows.map((row) => ({
		endpoint: row.endpoint,
		keys: { p256dh: row.p256dh, auth: row.auth },
	}));
