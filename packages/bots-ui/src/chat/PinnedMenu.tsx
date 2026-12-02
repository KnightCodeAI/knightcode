// The pinned messages of a bot's chat: a small pin button beside the chat's name when any are pinned, opening the
// list; choosing one scrolls the chat to it and highlights it.
import type { PinnedMessage } from "@knightcode/bots-protocol";
import { Pin } from "../icons/index.ts";
import { Menu, MenuItem } from "../primitives/Menu.tsx";
import { setQueryParam } from "../shell/routes.ts";
import { useResource, useStore } from "../state/store.ts";
import { formatStamp } from "./layout.ts";

/** The store key of a bot chat's pins, shared by the menu and the message actions. */
export const pinsKey = (botId: string) => `pins:${botId}`;

export function usePins(botId: string | undefined): PinnedMessage[] {
	const { data } = useResource(botId ? pinsKey(botId) : null, (api) => api.listPins({ botId: botId! }));
	return data?.pins ?? [];
}

/** Pins or unpins `entry`, keeping the shared list in step. */
export function usePinAction(botId: string | undefined) {
	const store = useStore();
	return botId
		? async (entry: { id: string; text: string; role: string; createdAt: number }, pinned: boolean) => {
				const { pins } = pinned
					? await store.api.pinMessage({
							botId,
							entryId: entry.id,
							text: entry.text,
							mine: entry.role === "user",
							at: entry.createdAt,
						})
					: await store.api.unpinMessage({ botId, entryId: entry.id });
				store.set<{ pins: PinnedMessage[] }>(pinsKey(botId), () => ({ pins }));
			}
		: undefined;
}

/** Scrolls the chat to a message and highlights it; one not loaded opens the chat at it instead. */
function showEntry(entryId: string) {
	const row = document.querySelector(`[data-ref="transcript"] [data-entry="${CSS.escape(entryId)}"]`);
	if (!row) return setQueryParam("entry", entryId);
	row.removeAttribute("data-highlighted");
	// A fresh attribute restarts the highlight's animation.
	requestAnimationFrame(() => row.setAttribute("data-highlighted", ""));
	row.scrollIntoView({
		block: "center",
		behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
	});
}

export function PinnedMenu({ botId, botName }: { botId: string; botName: string }) {
	const pins = usePins(botId);
	if (pins.length === 0) return null;
	return (
		<Menu
			label="Pinned messages"
			align="center"
			trigger={
				<button
					type="button"
					className="kb-pinned"
					aria-label={`${pins.length} pinned ${pins.length === 1 ? "message" : "messages"}`}
					data-ref="pinned-button"
				>
					<Pin size={14} strokeWidth={1.75} aria-hidden />
					<span className="kb-pinned__count">{pins.length}</span>
				</button>
			}
		>
			{pins.map((pin) => (
				<MenuItem key={pin.entryId} onSelect={() => showEntry(pin.entryId)}>
					<span className="kb-pinned__item">
						<span className="kb-pinned__who">
							{pin.mine ? "You" : botName} · {formatStamp(pin.at)}
						</span>
						<span className="kb-pinned__text">{pin.text}</span>
					</span>
				</MenuItem>
			))}
		</Menu>
	);
}
