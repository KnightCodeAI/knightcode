// Teaching by showing, as the reference does it: Teach a task (the composer's + menu) opens the full view with a
// banner; Start recording takes control and records; the recording goes on when the full view closes (the pane shows
// it) until Stop & save, which drafts the skill into the chat, or Discard. One recording at a time, kept here.
// ponytail: module state, so a reload forgets the recording (the server's session is then never stopped); persist it
// if that shows up.
import type { ComputerState } from "@knightcode/bots-protocol";
import { useSyncExternalStore } from "react";
import { BOTS, type BotList, type BotsStore, computerKey } from "../state/store.ts";

export interface Recording {
	botId: string;
	sessionId: string;
	startedAt: number;
}

let recording: Recording | undefined;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
	listeners.add(listener);
	return () => listeners.delete(listener);
};
const set = (next: Recording | undefined) => {
	recording = next;
	for (const listener of listeners) listener();
};

export function useRecording(): Recording | undefined {
	return useSyncExternalStore(subscribe, () => recording);
}

/** Takes or hands back control of the bot's screen. */
export async function setControl(store: BotsStore, botId: string, take: boolean): Promise<void> {
	const next = await store.api.setControl({ botId, take });
	store.set<ComputerState>(computerKey(store.peek<BotList>(BOTS)?.bots.find((bot) => bot.id === botId)), () => next);
}

export async function startRecording(store: BotsStore, botId: string): Promise<void> {
	const { sessionId } = await store.api.startTeaching({ botId, goal: "A task the owner showed on the screen" });
	set({ botId, sessionId, startedAt: Date.now() });
	await setControl(store, botId, true);
}

/** Stops the recording: `save` drafts the skill into the chat, otherwise it is dropped. Control goes back to the bot. */
export async function stopRecording(store: BotsStore, save: boolean): Promise<void> {
	const current = recording;
	if (!current) return;
	set(undefined);
	const { botId, sessionId } = current;
	await (save ? store.api.stopTeaching({ botId, sessionId }) : store.api.discardTeaching({ botId, sessionId }));
	await setControl(store, botId, false);
}

/** m:ss since the recording started. */
export function recordingTime(startedAt: number, now: number): string {
	const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
	return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
