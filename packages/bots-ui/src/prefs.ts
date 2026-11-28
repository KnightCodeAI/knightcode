// How this person likes the app to behave, kept in this browser: whether Enter sends, whether replies appear as they
// are written, and whether a link out of the app asks first. The app works the same when storage is unavailable; the
// choices then last until the page closes.
import { useSyncExternalStore } from "react";

export interface Prefs {
	/** Enter sends and Shift+Enter breaks the line; off, Enter breaks the line and Ctrl/Cmd+Enter sends. */
	sendWithEnter: boolean;
	/** Show a reply as it is written; off, it appears when it is finished. */
	streamReplies: boolean;
	/** Ask before opening a link to another site. */
	confirmLinks: boolean;
	/** Show the bot's model and thinking beside Send in a chat with one bot, to change them there. */
	modelInComposer: boolean;
}

export const DEFAULT_PREFS: Prefs = {
	sendWithEnter: true,
	streamReplies: true,
	confirmLinks: false,
	modelInComposer: false,
};

const KEY = "kb.prefs";
const listeners = new Set<() => void>();
let current: Prefs | undefined;

function read(): Prefs {
	try {
		const stored = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<Record<keyof Prefs, unknown>>;
		const picked = Object.fromEntries(
			(Object.keys(DEFAULT_PREFS) as (keyof Prefs)[])
				.filter((name) => typeof stored[name] === "boolean")
				.map((name) => [name, stored[name]]),
		);
		return { ...DEFAULT_PREFS, ...picked };
	} catch {
		return DEFAULT_PREFS;
	}
}

export function getPrefs(): Prefs {
	current ??= read();
	return current;
}

export function setPref<K extends keyof Prefs>(name: K, value: Prefs[K]): void {
	current = { ...getPrefs(), [name]: value };
	try {
		localStorage.setItem(KEY, JSON.stringify(current));
	} catch {
		// Kept for this page only.
	}
	for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

/** One preference; re-renders when it changes. */
export function usePref<K extends keyof Prefs>(name: K): Prefs[K] {
	return useSyncExternalStore(
		subscribe,
		() => getPrefs()[name],
		() => DEFAULT_PREFS[name],
	);
}
