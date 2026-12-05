// Text shared to the app from another app (Android's share sheet, through the web app's share target): it arrives as
// /share?title=&text=&url=, moves off the address at startup, is taken off the history entry at once, and waits here
// until the person picks the bot whose message box it goes into. Kept in memory only.
import { viewParam } from "./routes.ts";

type Listener = (text: string) => void;

let shared: string | undefined;
let draft: { botId: string; text: string } | undefined;
const listeners = new Set<Listener>();

/** What a share carries, as one text: its title, its text, then its link (not repeated when the text holds it). */
export function sharedText(params: URLSearchParams): string | undefined {
	const [title, text, url] = ["title", "text", "url"].map((name) => (params.get(name) ?? "").trim());
	const parts = [title, text, url && !text!.includes(url) ? url : ""].filter(Boolean);
	return parts.length > 0 ? parts.join("\n").slice(0, 8_000) : undefined;
}

/** Called once at startup: takes a share off the address (leaving "/"), so it is neither kept in history nor sent again. */
export function takeShareFromLocation(): string | undefined {
	if (typeof location === "undefined" || location.pathname !== "/share") return undefined;
	shared = sharedText(
		new URLSearchParams(
			["title", "text", "url"].flatMap((name) => {
				const value = viewParam(name);
				return value === null ? [] : [[name, value]];
			}),
		),
	);
	history.replaceState(null, "", "/");
	return shared;
}

export const pendingShare = () => shared;
export function clearShare(): void {
	shared = undefined;
}

/** Hands the shared text to `botId`'s message box, now if it is on screen, else when it opens. */
export function sendShareTo(botId: string): void {
	if (shared === undefined) return;
	draft = { botId, text: shared };
	shared = undefined;
	for (const listener of listeners) listener(botId);
}

/** The text waiting for `botId`'s message box, taken once. */
export function takeDraftFor(botId: string | undefined): string | undefined {
	if (!draft || draft.botId !== botId) return undefined;
	const text = draft.text;
	draft = undefined;
	return text;
}

export function onShareSent(listener: Listener): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}
