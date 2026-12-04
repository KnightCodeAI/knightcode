// Brief notices: one island at the top that morphs from one notice to the next, opening to show more and an action
// such as Undo. A notice about a bot shows that bot's face, reacting to the news. It sits top right, under the toolbar
// buttons; with a dialog or sheet open, at the very top above it. Dialogs and sheets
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
/** The padding Sileo puts around the island, and the space kept between it and what it sits beside. */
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

	// Shown a frame later: a form that toasts as it closes (Save) has gone by then, so the island sits under the
	// toolbar rather than above a dialog that is no longer there.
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

	const island = <Toaster position="top-right" />;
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

/**
 * Sets where the island sits: top right, just under the row of the chat's name pill and the pane's buttons, its right
 * edge in line with theirs, so it covers neither. With a dialog or sheet open (the scrim covers that row) it sits at the
 * very top, above the dialog.
 */
function place(host: HTMLElement): void {
	const modal = openModal();
	const row = modal
		? undefined
		: (visible(document.querySelector("[data-ref=chat-header]")) ??
			visible(document.querySelector("[data-ref=toolbar]")));
	host.style.setProperty("--kb-toast-top", `${row ? Math.round(row.bottom + GAP - PADDING) : 0}px`);
}

function visible(element: Element | null): DOMRect | undefined {
	const rect = element?.getBoundingClientRect();
	return rect && rect.width > 0 && rect.height > 0 ? rect : undefined;
}
