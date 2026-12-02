// How a thread's entries are laid out: a day stamp before each new day, and runs of messages from one speaker
// grouped so their bubbles join.
import type { Entry, RoutineRunEntry } from "@knightcode/bots-protocol";

export type Place = "single" | "first" | "middle" | "last";

export type BotMessageEntry = Extract<Entry, { kind: "bot-message" }>;

/**
 * `run`: a bot-to-bot row's consecutive bot messages, the row's own first; they show as one row. `runs`: quiet runs of
 * one routine in a row (nothing new), the row's own first; they fold into one line.
 */
export type Row =
	| { kind: "day"; key: string; at: number }
	| { kind: "entry"; key: string; entry: Entry; place: Place; run?: BotMessageEntry[]; runs?: RoutineRunEntry[] };

/** A quiet spell this long gets its own stamp. ponytail: measured only as between 13 and 47 minutes; 30 is a guess. */
export const STAMP_GAP_MS = 30 * 60_000;

/**
 * A routine's run as its line, then its words as the bot's own messages in the chat, as any answer of the bot's is. A
 * quiet run's words stay out: it found nothing to say. Words from a run beside a busy chat come from another
 * conversation, so their ids take the run's to stay apart from the chat's own.
 */
export function withRunAnswers(entries: readonly Entry[]): Entry[] {
	return entries.flatMap((entry): Entry[] =>
		entry.kind !== "routine-run" || entry.status === "quiet"
			? [entry]
			: [
					entry,
					...entry.messages.map((message): Entry => ({
						kind: "message",
						id: message.streaming || entry.id.startsWith("alongside-") ? `${entry.id}:${message.id}` : message.id,
						role: "assistant",
						text: message.text,
						createdAt: message.createdAt || entry.createdAt,
						...(message.streaming ? { streaming: true } : {}),
					})),
				],
	);
}

/** The rows to render for `entries`, in order. */
export function layoutEntries(all: readonly Entry[], timeZone?: string): Row[] {
	const entries = withRunAnswers(all);
	const dayOf = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
	const rows: Row[] = [];
	// A stamp before each new day, and after a long quiet spell within one; runs never join across a stamp.
	const stampBefore = (index: number) =>
		index === 0 ||
		dayOf.format(entries[index]!.createdAt) !== dayOf.format(entries[index - 1]!.createdAt) ||
		entries[index]!.createdAt - entries[index - 1]!.createdAt > STAMP_GAP_MS;
	for (const [index, entry] of entries.entries()) {
		if (stampBefore(index)) rows.push({ kind: "day", key: `day-${entry.id}`, at: entry.createdAt });
		const last = rows.at(-1);
		if (entry.kind === "bot-message") {
			if (last?.kind === "entry" && last.run) last.run.push(entry);
			else rows.push({ kind: "entry", key: entry.id, entry, place: "single", run: [entry] });
			continue;
		}
		if (entry.kind === "routine-run") {
			const quiet = entry.status === "quiet";
			const same = last?.kind === "entry" && last.runs?.[0] && sameRoutine(last.runs[0], entry);
			if (quiet && same) last.runs!.push(entry);
			else rows.push({ kind: "entry", key: entry.id, entry, place: "single", ...(quiet ? { runs: [entry] } : {}) });
			continue;
		}
		const joinsPrevious = index > 0 && sameSpeaker(entries[index - 1]!, entry) && !stampBefore(index);
		const joinsNext = index < entries.length - 1 && sameSpeaker(entry, entries[index + 1]!) && !stampBefore(index + 1);
		const place: Place = joinsPrevious ? (joinsNext ? "middle" : "last") : joinsNext ? "first" : "single";
		rows.push({ kind: "entry", key: entry.id, entry, place });
	}
	return rows;
}

/** Two runs of one routine (a run from before runs named their routine, by its name). */
const sameRoutine = (a: RoutineRunEntry, b: RoutineRunEntry) =>
	a.routineId && b.routineId ? a.routineId === b.routineId : a.name === b.name;

function sameSpeaker(a: Entry, b: Entry): boolean {
	return a.kind === "message" && b.kind === "message" && a.role === b.role && a.botId === b.botId;
}

/** "Sun, Oct 18 8:55 AM". */
export function formatDay(at: number, timeZone?: string): string {
	const parts = new Intl.DateTimeFormat("en-US", {
		timeZone,
		weekday: "short",
		month: "short",
		day: "numeric",
		hour: "numeric",
		minute: "2-digit",
	}).formatToParts(at);
	const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? "";
	return `${get("weekday")}, ${get("month")} ${get("day")} ${get("hour")}:${get("minute")} ${get("dayPeriod")}`;
}

/** A transcript stamp: "Today 2:12 PM", "Yesterday 2:12 PM", otherwise the full day ("Sun, Oct 18 8:55 AM"). */
export function formatStamp(at: number, now = Date.now(), timeZone?: string): string {
	const day = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
	if (day.format(at) === day.format(now)) return `Today ${formatTime(at, timeZone)}`;
	if (day.format(at) === day.format(now - 86_400_000)) return `Yesterday ${formatTime(at, timeZone)}`;
	return formatDay(at, timeZone);
}

/** How long ago, as the Library shows it on hover: "now", "5m", "3h", "2d", "4mo", "1y". */
export function formatAge(at: number, now = Date.now()): string {
	const seconds = Math.max(0, Math.floor((now - at) / 1000));
	const day = 86_400;
	if (seconds < 60) return "now";
	if (seconds < 3_600) return `${Math.floor(seconds / 60)}m`;
	if (seconds < day) return `${Math.floor(seconds / 3_600)}h`;
	if (seconds < 30 * day) return `${Math.floor(seconds / day)}d`;
	if (seconds < 365 * day) return `${Math.floor(seconds / (30 * day))}mo`;
	return `${Math.floor(seconds / (365 * day))}y`;
}

/** The Library's day group: since local midnight, since midnight six days ago, or older. */
export function libraryGroup(at: number, now = Date.now()): "today" | "week" | "older" {
	const midnight = (daysAgo: number) => {
		const start = new Date(now);
		start.setDate(start.getDate() - daysAgo);
		return start.setHours(0, 0, 0, 0);
	};
	return at >= midnight(0) ? "today" : at >= midnight(6) ? "week" : "older";
}

/** "8:55 AM". */
export function formatTime(at: number, timeZone?: string): string {
	return new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit" }).format(at);
}
