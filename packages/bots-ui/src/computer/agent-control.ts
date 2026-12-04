// Who has the bot's screen, as its frame shows it. The bot is in control while it works its computer (a step on it
// within the last while of a run); the owner while they hold it; and when the bot asks the owner to take over (to sign
// in, or pass a check) the screen is theirs to take. Watching is the rest: nobody acting.
import type { InboxItem } from "@knightcode/bots-protocol";
import { useEffect, useState } from "react";
import type { ScreenStep } from "../state/cursor.ts";

export type ControlMode = "agent" | "asking" | "user" | "watching";

/** A step this recent, in a run still going, keeps the bot in control: it may be reading or thinking between steps. */
export const AGENT_STEP_MS = 90_000;
/** The look's change from one mode to the next, as the reference times it. */
export const CONTROL_TRANSITION_MS = 700;
export const CONTROL_EASE = "cubic-bezier(0.34, 0.69, 0.1, 1)";

export interface ControlInput {
	/** The bot's run is going. */
	working: boolean;
	step: ScreenStep | undefined;
	/** performance.now(). */
	now: number;
	/** The owner holds the screen. */
	controlling: boolean;
	/** The bot asked the owner to take over, and that request is open. */
	asking: boolean;
}

export function controlMode({ working, step, now, controlling, asking }: ControlInput): ControlMode {
	if (controlling) return "user";
	if (asking) return "asking";
	if (working && step && now - step.at < AGENT_STEP_MS) return "agent";
	return "watching";
}

/** The bot's open takeover request, if it has one: its chat entry and what it needs. */
export function openTakeover(
	items: readonly InboxItem[] | undefined,
	botId: string,
): { entryId: string; reason: string } | undefined {
	const item = items?.find((it) => it.kind === "takeover" && it.botId === botId && !it.done && it.entryId);
	return item?.entryId ? { entryId: item.entryId, reason: item.title } : undefined;
}

/**
 * The mode now, and again when the bot's last step goes stale (no event marks that moment, so a timer does).
 */
export function useControlMode(input: Omit<ControlInput, "now">): ControlMode {
	const [, setTick] = useState(0);
	const mode = controlMode({ ...input, now: performance.now() });
	const staleAt = input.step ? input.step.at + AGENT_STEP_MS : undefined;
	useEffect(() => {
		if (mode !== "agent" || staleAt === undefined) return;
		const timer = setTimeout(() => setTick((tick) => tick + 1), Math.max(0, staleAt - performance.now()) + 50);
		return () => clearTimeout(timer);
	}, [mode, staleAt]);
	return mode;
}
