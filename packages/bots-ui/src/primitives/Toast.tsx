// Brief notices: one island at the top that morphs from one notice to the next, opening to show more and an action
// such as Undo. A notice about a bot shows that bot's face, reacting to the news. It sits in the bottom right corner,
// clear of the toolbar and lifted above any control along the foot of the window. Dialogs and sheets
// live in the browser's top layer, so the island gets a top-layer host of its own, raised over them for each notice.
import type { Bot } from "@knightcode/bots-protocol";
import { createContext, type ReactNode, useCallback, useContext, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { type SileoOptions, sileo, Toaster } from "sileo";
import { BotAvatar } from "../avatar/BotAvatar.tsx";
import type { AvatarState } from "../avatar/BotAvatarView.tsx";
import { Check, CircleAlert, Info, X } from "../icons/index.ts";

export type ToastTone = "success" | "error" | "warning" | "info";

export interface ToastMessage {
	/** The headline: a few words that fit on one line. */
	text: string;
	/** More to say, shown under the headline as the island opens. */
	detail?: string;
	/** Done, went wrong, worth a look, or (the default) just so you know. */
	tone?: ToastTone;
	/** The bot the notice is about: its face stands in for the icon, and reacts. */
	bot?: Bot;
	/** How the face reacts; by default, by the tone. */
	mood?: AvatarState;
	action?: { label: string; onAction: () => void };
}

const ICONS: Record<ToastTone, ReactNode> = {
	success: <Check size={16} strokeWidth={2.4} />,
	error: <X size={16} strokeWidth={2.4} />,
	warning: <CircleAlert size={16} />,
	info: <Info size={16} />,
};

const MOODS: Record<ToastTone, AvatarState> = {
	success: "finished",
	error: "sad",
	warning: "surprised",
	info: "notifying",
};

/** How long a notice stays: longer when it offers an action, so there is time to take it. */
const DURATION_MS = 6000;
const ACTION_DURATION_MS = 9000;

/** How often an open island checks where it belongs, following a sheet that closed under it or a resized window. */
const PLACE_EVERY_MS = 200;
/** The island's width, the padding Sileo puts around it, and the space kept between it and what it sits beside. */
const ISLAND_WIDTH = 350;
const PADDING = 12;
const GAP = 12;

const ToastContext = createContext<(message: ToastMessage) => void>(() => undefined);

/** Shows `message` as a toast. Requires a `ToastProvider` above. */
export function useToast(): (message: ToastMessage) => void {
	return useContext(ToastContext);
}

/** The island and its host. */
export function ToastProvider({ children }: { children: ReactNode }) {
	const [host, setHost] = useState<HTMLDivElement>();
	const [spoken, setSpoken] = useState("");
	const hostRef = useRef<HTMLDivElement>(undefined);

	useLayoutEffect(() => {
		const element = document.createElement("div");
		element.className = "kb-layer kb-toast-layer";
		element.setAttribute("popover", "manual");
		document.body.append(element);
		hostRef.current = element;
		setHost(element);
		let timer: ReturnType<typeof setInterval> | undefined;
		// The island's own markup: the screen reader hears the notice once, from the status line below, not again from
		// the island's live region or its drawing.
		const observer = new MutationObserver(() => {
			for (const node of element.querySelectorAll("[data-sileo-viewport][aria-live]"))
				node.removeAttribute("aria-live");
			for (const node of element.querySelectorAll("[data-sileo-canvas]:not([aria-hidden])"))
				node.setAttribute("aria-hidden", "true");
			const showing = element.querySelector("[data-sileo-toast]") !== null;
			if (showing && timer === undefined) timer = setInterval(() => place(element), PLACE_EVERY_MS);
			if (!showing) {
				clearInterval(timer);
				timer = undefined;
				if (element.matches(":popover-open")) element.hidePopover?.();
			}
		});
		observer.observe(element, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-exiting"] });
		return () => {
			observer.disconnect();
			clearInterval(timer);
			element.remove();
		};
	}, []);

	// Shown a frame later: a form that toasts as it closes (Save) has gone by then, so the island does not lift
	// above buttons that are no longer there.
	const show = useCallback((message: ToastMessage) => {
		requestAnimationFrame(() => present(message));
	}, []);

	const present = useCallback((message: ToastMessage) => {
		const tone = message.tone ?? "info";
		const element = hostRef.current;
		if (element) {
			place(element);
			// The top layer stacks in the order things were shown: showing the host again puts it over a dialog or sheet
			// that opened after it.
			if (element.matches(":popover-open")) element.hidePopover?.();
			element.showPopover?.();
		}
		const options: SileoOptions = {
			title: message.text,
			description: message.detail,
			icon: message.bot ? (
				<BotAvatar
					bot={message.bot}
					state={message.mood ?? MOODS[tone]}
					size={24}
					isInteractive={false}
					isFollowingPointer={false}
				/>
			) : (
				ICONS[tone]
			),
			styles: message.bot ? { badge: "kb-toast__face" } : undefined,
			duration: message.action ? ACTION_DURATION_MS : DURATION_MS,
		};
		const action = message.action;
		if (action)
			options.button = {
				title: action.label,
				onClick: () => {
					action.onAction();
					sileo.dismiss(id);
				},
			};
		const id = sileo[tone](options);
		// Cleared first, so the same words twice are still read out.
		setSpoken("");
		requestAnimationFrame(() => setSpoken(message.detail ? `${message.text}. ${message.detail}` : message.text));
	}, []);

	const island = <Toaster position="bottom-right" />;
	return (
		<ToastContext.Provider value={show}>
			{children}
			{host ? createPortal(island, host) : island}
			<div className="kb-visually-hidden" role="status" aria-live="polite">
				{spoken}
			</div>
		</ToastContext.Provider>
	);
}

/** An open dialog or sheet (not one on its way out). */
function openModal(): Element | null {
	return document.querySelector(".kb-layer:popover-open :is(.kb-dialog, .kb-sheet):not([data-state=closed])");
}

/** What sits along the foot of the window and must stay clickable: the message box (its Send button), a dialog's or
 * sheet's buttons, the computer's controls. */
const FOOT_CONTROLS = [
	"[data-ref=composer-dock] .kb-composer",
	".kb-sheet__footer",
	".kb-dialog__footer",
	".kb-computer-full__controls",
];

/**
 * Sets where the island sits: the bottom right corner, lifted just above whatever control is under it there (the
 * message box, a sheet's or dialog's buttons, the computer's controls). With a dialog or sheet open, what is behind
 * its scrim does not count.
 */
function place(host: HTMLElement): void {
	const modal = openModal();
	const right = window.innerWidth - PADDING;
	const left = right - Math.min(ISLAND_WIDTH, window.innerWidth - 2 * PADDING);
	let bottom = 0;
	for (const element of document.querySelectorAll(FOOT_CONTROLS.join(", "))) {
		if (modal && !element.closest(".kb-layer")) continue;
		const rect = visible(element);
		if (!rect || rect.right < left || rect.left > right || rect.top < window.innerHeight / 2) continue;
		bottom = Math.max(bottom, Math.round(window.innerHeight - rect.top + GAP - PADDING));
	}
	host.style.setProperty("--kb-toast-bottom", `${bottom}px`);
}

function visible(element: Element | null): DOMRect | undefined {
	const rect = element?.getBoundingClientRect();
	return rect && rect.width > 0 && rect.height > 0 ? rect : undefined;
}
