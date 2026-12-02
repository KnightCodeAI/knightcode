// The account's routines as a calendar feed: a secret URL a calendar app (Google Calendar, Apple Calendar, Outlook)
// subscribes to, listing each scheduled run of the next 30 days at the time the scheduler fires it. Only the token's
// hash is kept, so the URL is shown once; a new one replaces it and turning it off deletes it. The feed names each
// routine and its bot, never what the routine does: a calendar service fetches it from its own servers.
import type { Routine } from "@knightcode/bots-protocol";
import type { Sql } from "@knightcode/bots-ports";
import { randomToken, sha256 } from "../auth/util.ts";
import { routineCalendar } from "./store.ts";

/** How far ahead the feed lists runs. */
export const FEED_DAYS = 30;
/** How long a run lasts on the calendar: long enough to see, as no run has a known length. */
const EVENT_MINUTES = 15;

export type FeedState = { createdAt: number; lastReadAt?: number };

/** A new feed URL, replacing any earlier one (which stops working). Runs in the account's scope. */
export async function mintFeed(
	sql: Sql,
	accountId: string,
	origin: string,
	now = Date.now(),
): Promise<{ url: string; createdAt: number }> {
	const token = randomToken(24);
	await sql.query(
		`INSERT INTO routine_feeds (account_id, token_hash, created_at) VALUES ($1, $2, $3)
		 ON CONFLICT (account_id) DO UPDATE SET token_hash = excluded.token_hash, created_at = excluded.created_at, last_read_at = NULL`,
		[accountId, await sha256(token), now],
	);
	return { url: `${origin}/feeds/routines/${token}.ics`, createdAt: now };
}

export async function feedState(sql: Sql, accountId: string): Promise<FeedState | undefined> {
	const { rows } = await sql.query<{ created_at: string; last_read_at: string | null }>(
		"SELECT created_at, last_read_at FROM routine_feeds WHERE account_id = $1",
		[accountId],
	);
	const row = rows[0];
	if (!row) return undefined;
	return { createdAt: Number(row.created_at), ...(row.last_read_at ? { lastReadAt: Number(row.last_read_at) } : {}) };
}

export async function stopFeed(sql: Sql, accountId: string): Promise<void> {
	await sql.query("DELETE FROM routine_feeds WHERE account_id = $1", [accountId]);
}

/** The account a feed token belongs to, noting that it was read. Runs in the system scope: the URL names no account. */
export async function feedAccount(sql: Sql, token: string, now = Date.now()): Promise<string | undefined> {
	if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) return undefined;
	const { rows } = await sql.query<{ account_id: string }>(
		"UPDATE routine_feeds SET last_read_at = $2 WHERE token_hash = $1 RETURNING account_id",
		[await sha256(token), now],
	);
	return rows[0]?.account_id;
}

/** Text as iCalendar keeps it: backslashes, commas, semicolons and line breaks escaped. */
const escaped = (text: string) =>
	text.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");

/** A UTC time as iCalendar writes it (20260105T090000Z). */
const stamp = (at: number) =>
	new Date(at)
		.toISOString()
		.replace(/[-:]/g, "")
		.replace(/\.\d{3}/, "");

/** One content line, folded at 75 octets as iCalendar requires (a continuation starts with a space). */
function folded(line: string): string {
	const bytes = new TextEncoder().encode(line);
	if (bytes.length <= 75) return line;
	const parts: string[] = [];
	let current = "";
	let size = 0;
	for (const char of line) {
		const width = new TextEncoder().encode(char).length;
		if (size + width > (parts.length === 0 ? 75 : 74)) {
			parts.push(current);
			current = "";
			size = 0;
		}
		current += char;
		size += width;
	}
	parts.push(current);
	return parts.join("\r\n ");
}

/** The feed: every scheduled run of the account's active routines from `now` for FEED_DAYS days. */
export function routineFeed(input: {
	routines: readonly Routine[];
	botNames: ReadonlyMap<string, string>;
	origin: string;
	now: number;
}): string {
	const { routines, botNames, origin, now } = input;
	const byId = new Map(routines.map((routine) => [routine.id, routine]));
	const host = new URL(origin).host;
	const lines = [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//KnightCode//Bots routines//EN",
		"CALSCALE:GREGORIAN",
		"METHOD:PUBLISH",
		"X-WR-CALNAME:Bots routines",
		"REFRESH-INTERVAL;VALUE=DURATION:PT1H",
		"X-PUBLISHED-TTL:PT1H",
	];
	const runs = routineCalendar(routines, now, now + FEED_DAYS * 24 * 60 * 60 * 1000);
	for (const run of runs) {
		const routine = byId.get(run.routineId);
		if (!routine) continue;
		const bot = botNames.get(run.botId) ?? "A bot";
		lines.push(
			"BEGIN:VEVENT",
			`UID:${run.routineId}-${run.at}@${host}`,
			`DTSTAMP:${stamp(now)}`,
			`DTSTART:${stamp(run.at)}`,
			`DURATION:PT${EVENT_MINUTES}M`,
			`SUMMARY:${escaped(`${routine.name} (${bot})`)}`,
			`DESCRIPTION:${escaped(`${bot} runs its routine "${routine.name}".`)}`,
			`URL:${origin}/bots/${encodeURIComponent(run.botId)}/routines/${encodeURIComponent(run.routineId)}`,
			"END:VEVENT",
		);
	}
	lines.push("END:VCALENDAR");
	return `${lines.map(folded).join("\r\n")}\r\n`;
}
