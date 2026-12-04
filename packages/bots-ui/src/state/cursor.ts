// The bot's pointer on its computer, as the screen preview draws it. Each move or click bumps `seq` (the first point
// appears in place, later ones glide), a click bumps `clickSeq` (its pulse), and `msSinceMove` says how long before
// this event the pointer last moved, so a click right after a move pulses once the glide lands.

export interface BotCursor {
	x: number;
	y: number;
	click: boolean;
	seq: number;
	clickSeq: number;
	/** When the pointer last changed position; null until it has moved once. */
	movedAt: number | null;
	msSinceMove: number | null;
}

export const cursorKey = (botId: string): string => `cursor:${botId}`;

export function stepCursor(
	prev: BotCursor | undefined,
	event: { x: number; y: number; click: boolean },
	now: number,
): BotCursor {
	const movedAt = prev && (prev.x !== event.x || prev.y !== event.y) ? now : (prev?.movedAt ?? null);
	return {
		x: event.x,
		y: event.y,
		click: event.click,
		seq: (prev?.seq ?? 0) + 1,
		clickSeq: (prev?.clickSeq ?? 0) + (event.click ? 1 : 0),
		movedAt,
		msSinceMove: movedAt === null ? null : now - movedAt,
	};
}

/** What the bot last did on its computer ("Clicking", "Opening github.com"), and when, as its pointer says it. */
export interface ScreenStep {
	label: string;
	/** performance.now() when it arrived. */
	at: number;
	seq: number;
}

export const screenStepKey = (botId: string): string => `screen-step:${botId}`;

export function stepScreen(prev: ScreenStep | undefined, label: string, now: number): ScreenStep {
	return { label, at: now, seq: (prev?.seq ?? 0) + 1 };
}
