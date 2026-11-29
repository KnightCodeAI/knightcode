// Copyright 2026 Elie Steinbock and contributors
// Modifications copyright 2026 KnightCode contributors
//
// Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except in compliance with
// the License. You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software distributed under the License is distributed on
// an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the License for the
// specific language governing permissions and limitations under the License.

// The present moment, stated before each input a run takes. Models have no clock: without an anchor they guess "now"
// from training data or from times quoted in the chat, and "remind me in 2 minutes" needs the owner's time. The note
// is its own entry before the input, so the system prompt (the cached prefix) does not change every minute, and the
// chat never shows it. With the owner's time zone their wall-clock time leads; after a pause it says when the last
// message came, so the bot does not read its own earlier "it's Wednesday night" as a mistake. It replaces the date-only
// "today" section of the prompt.
import type { Database } from "@knightcode/bots-ports";
import { readAccount } from "../account/account.ts";
import { meta, setMeta } from "./bots.ts";

/** The entry kind the note is written as: the model reads it, the chat does not show it. */
export const TIME_ENTRY = "bots.time";

const HOUR_MS = 3_600_000;

/** What the bot is told about the present moment, in the owner's zone when it is known. */
export function currentTimeText(now: Date, timeZone?: string, previousInputAt?: Date): string {
	const iso = now.toISOString().replace(/\.\d{3}Z$/, "Z");
	const local = timeZone ? localDateTime(now, timeZone) : undefined;
	const anchor = local
		? `Current date and time for the owner: ${local} (${timeZone}). That is ${iso} (UTC).`
		: `Current date and time: ${weekdayIn(now, "UTC")}, ${iso} (UTC).`;
	return [
		anchor,
		previousInputAt && previousNote(now, previousInputAt, local ? timeZone : undefined),
		local
			? `Use the owner's time zone for times you mention unless they ask otherwise, judge what is past, upcoming, or overdue from it, write absolute dates rather than relative ones, and pass ${timeZone} as timeZone when you schedule.`
			: "Use it to judge what is past, upcoming, or overdue, and write absolute dates rather than relative ones.",
		"Never infer today's date from your training data or from timestamps quoted in the conversation.",
	]
		.filter(Boolean)
		.join(" ");
}

function previousNote(now: Date, sentAt: Date, timeZone?: string): string | undefined {
	const gap = now.getTime() - sentAt.getTime();
	if (gap < HOUR_MS) return undefined;
	const hours = Math.round(gap / HOUR_MS);
	const when =
		(timeZone && localDateTime(sentAt, timeZone)) ??
		`${weekdayIn(sentAt, "UTC")}, ${sentAt.toISOString().slice(0, 16).replace("T", " ")} (UTC)`;
	const ago = hours < 48 ? `${hours} hour${hours === 1 ? "" : "s"}` : `${Math.round(hours / 24)} days`;
	return `The previous message in this chat was sent ${when}, ${ago} earlier. Time passing is not an error in what you said earlier.`;
}

/** The owner's present moment for a check that reads their words: "Saturday, 2026-10-17 22:15 (UTC+13:00), Pacific/Auckland". */
export function ownerNow(now: Date, timeZone: string): string {
	const local = localDateTime(now, timeZone);
	return local
		? `${local}, ${timeZone}`
		: `${weekdayIn(now, "UTC")}, ${now.toISOString().slice(0, 16).replace("T", " ")} (UTC)`;
}

function weekdayIn(now: Date, timeZone: string): string {
	return new Intl.DateTimeFormat("en-US", { weekday: "long", timeZone }).format(now);
}

/** "Saturday, 2026-10-17 22:15 (UTC+13:00)", or undefined for a zone the runtime does not know. */
function localDateTime(now: Date, timeZone: string): string | undefined {
	let parts: Intl.DateTimeFormatPart[];
	try {
		parts = new Intl.DateTimeFormat("en-US", {
			timeZone,
			weekday: "long",
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			hourCycle: "h23",
			timeZoneName: "longOffset",
		}).formatToParts(now);
	} catch {
		return undefined;
	}
	const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((entry) => entry.type === type)?.value ?? "";
	// "GMT+05:30" / "GMT" from longOffset, shown as UTC to match the instant beside it.
	const offset = part("timeZoneName").replace(/^GMT/, "UTC") || "UTC";
	return `${part("weekday")}, ${part("year")}-${part("month")}-${part("day")} ${part("hour")}:${part("minute")} (${offset === "UTC" ? "UTC+00:00" : offset})`;
}

/**
 * The note for the input `requestId` is about to take, and the time of this input remembered for the next one. The
 * note goes to `write` (the run's conversation), ahead of the input.
 */
export async function noteCurrentTime(
	database: Database,
	bot: { accountId: string; botId: string },
	requestId: string,
	write: (entry: { requestId: string; kind: string; text: string }) => Promise<void>,
	now = new Date(),
): Promise<void> {
	const { timeZone, previous } = await database.account(bot.accountId, async (sql) => {
		const previous = Number((await meta(sql, bot.botId, "last_input_at")) ?? 0);
		await setMeta(sql, bot.accountId, bot.botId, "last_input_at", String(now.getTime()));
		return { timeZone: (await readAccount(sql, bot.accountId)).timeZone, previous };
	});
	await write({
		requestId: `time:${requestId}`,
		kind: TIME_ENTRY,
		text: currentTimeText(now, timeZone || undefined, previous ? new Date(previous) : undefined),
	});
}
