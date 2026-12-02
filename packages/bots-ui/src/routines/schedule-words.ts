// A routine's triggers in plain words for its calendar card: the common cron shapes ("Weekdays at 9:00 AM", "Every
// hour"), a reminder's moment, and what an event trigger listens for. A schedule in another time zone than this device's
// names its zone; anything rarer reads as a custom schedule with its cron.
import type { Trigger } from "@knightcode/bots-protocol";

const DAY_NAMES = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"];

const EVENT_WORDS: Record<string, string> = {
	github: "When GitHub events arrive",
	slack: "When Slack messages arrive",
	email: "When email arrives",
	composio: "When an app event arrives",
	webhook: "When its webhook is called",
	watch: "When a watched page changes",
};

/** "9:00 AM" for an hour and minute of the day. */
function clock(hour: number, minute: number): string {
	return new Date(2000, 0, 1, hour, minute).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

/** "Mondays, Wednesdays and Fridays" from cron's day-of-week field, or undefined when it is not a plain list. */
function weekdays(field: string): string | undefined {
	if (field === "1-5") return "Weekdays";
	if (field === "0,6" || field === "6,0" || field === "6-7" || field === "6,7") return "Weekends";
	if (!/^[0-7](,[0-7])*$/.test(field)) return undefined;
	const days = [...new Set(field.split(",").map((day) => Number(day) % 7))].sort(
		(a, b) => ((a + 6) % 7) - ((b + 6) % 7),
	);
	const names = days.map((day) => DAY_NAMES[day]!);
	return names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

const ordinal = (n: number) =>
	`${n}${n % 10 === 1 && n !== 11 ? "st" : n % 10 === 2 && n !== 12 ? "nd" : n % 10 === 3 && n !== 13 ? "rd" : "th"}`;

/** A cron expression in words, or undefined for one too unusual to say simply. */
export function cronWords(cron: string): string | undefined {
	const fields = cron.trim().split(/\s+/);
	if (fields.length !== 5) return undefined;
	const [minute, hour, dayOfMonth, month, dayOfWeek] = fields as [string, string, string, string, string];
	const every = /^\*\/(\d+)$/.exec(minute);
	if (every && hour === "*" && dayOfMonth === "*" && month === "*" && dayOfWeek === "*")
		return Number(every[1]) === 1 ? "Every minute" : `Every ${Number(every[1])} minutes`;
	if (!/^\d+$/.test(minute) || month !== "*") return undefined;
	const m = Number(minute);
	if (hour === "*" && dayOfMonth === "*" && dayOfWeek === "*")
		return m === 0 ? "Every hour" : `Every hour at :${String(m).padStart(2, "0")}`;
	if (!/^\d+$/.test(hour)) return undefined;
	const at = clock(Number(hour), m);
	if (dayOfMonth === "*" && dayOfWeek === "*") return `Every day at ${at}`;
	if (dayOfMonth === "*") {
		const days = weekdays(dayOfWeek);
		return days ? `${days} at ${at}` : undefined;
	}
	if (/^\d+$/.test(dayOfMonth) && dayOfWeek === "*") return `Monthly on the ${ordinal(Number(dayOfMonth))} at ${at}`;
	return undefined;
}

/** One trigger in words. */
export function triggerWords(trigger: Trigger, deviceZone = Intl.DateTimeFormat().resolvedOptions().timeZone): string {
	if (trigger.kind !== "schedule") return EVENT_WORDS[trigger.kind] ?? "When an event arrives";
	const zone = trigger.timeZone && trigger.timeZone !== deviceZone ? ` (${trigger.timeZone})` : "";
	if (!trigger.cron && trigger.at !== undefined)
		return `Once, ${new Date(trigger.at).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`;
	const words = trigger.cron ? cronWords(trigger.cron) : undefined;
	return words ? `${words}${zone}` : `Custom schedule: ${trigger.cron ?? "none"}${zone}`;
}
