// Pace on a usage bar: how far through its period the account is, marked on the bar, so use ahead of an even pace
// shows before it runs out. With enough of the period gone to judge, use ahead of pace gives the day it would run out.

const DAY = 24 * 60 * 60 * 1000;

export interface Pace {
	/** The share of the period gone, 0 to 100: where the mark sits. */
	percent: number;
	/** When use at its rate so far reaches the whole, if that is before the period ends. */
	runsOutAt?: number;
}

/**
 * The pace of `used` out of `total` over the period from `start` to `end` at `now`. A forecast needs a tenth of the
 * period gone (an early burst says little) and some use.
 */
export function paceOf(input: { start: number; end: number; now: number; used: number; total: number }): Pace {
	const { start, end, now, used, total } = input;
	const length = end - start;
	if (length <= 0) return { percent: 0 };
	const gone = Math.min(1, Math.max(0, (now - start) / length));
	const pace: Pace = { percent: Math.round(gone * 1000) / 10 };
	if (gone < 0.1 || used <= 0 || total <= 0 || used >= total) return pace;
	const runsOutAt = start + (now - start) * (total / used);
	return runsOutAt < end ? { ...pace, runsOutAt } : pace;
}

/** The UTC calendar month around `now`: computer hours count from the 1st. */
export function utcMonth(now: number): { start: number; end: number } {
	const at = new Date(now);
	return {
		start: Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1),
		end: Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1),
	};
}

/** The period a cap counts over (UTC days and months), from when it next starts again. */
export function capPeriod(period: "day" | "month", resetsAt: number): { start: number; end: number } {
	if (period === "day") return { start: resetsAt - DAY, end: resetsAt };
	const start = new Date(resetsAt);
	start.setUTCMonth(start.getUTCMonth() - 1);
	return { start: start.getTime(), end: resetsAt };
}

/** When a forecast lands, as "around Dec 20" for a month or "around 4:30 PM" for a day. */
export function around(at: number, period: "day" | "month"): string {
	const when = new Date(at).toLocaleString(
		undefined,
		period === "day" ? { hour: "numeric", minute: "2-digit" } : { month: "short", day: "numeric" },
	);
	return `around ${when}`;
}
