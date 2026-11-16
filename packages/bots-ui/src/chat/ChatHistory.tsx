// "Your messages": the composer's history button gathers what you sent in this chat into a stack above the message
// box. Each message is one object on screen: opening lifts it out of its place in the transcript (its spot there goes
// empty) and flies it into the stack, newest first, while the transcript dims under a blur. Picking one jumps the
// transcript so that message sits near the top, and every message flies back into its own spot.
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";

export interface HistoryMessage {
	id: string;
	text: string;
}

export interface ChatHistoryProps {
	open: boolean;
	messages: HistoryMessage[];
	/** The transcript scroller the messages fly from and back to. */
	scroller: RefObject<HTMLDivElement | null>;
	/** The bot's colour, so the stack wears the same bubbles as the transcript. */
	color?: string;
	onClose: () => void;
}

// Measured on kobra.systems: opening staggers newest-first; closing moves everything together on the same curve.
const OPEN_MS = 340;
const CLOSE_MS = 260;
const STAGGER_MS = 25;
const FLY_EASE = "cubic-bezier(0.32, 0.72, 0, 1)";
/** A message whose home is out of view drops in from (and lifts back out to) this far above, fading and blurred. */
const OFFSCREEN_LIFT = 200;
/** How far below the transcript's top a picked message lands, clear of the floating header. */
const PICK_TOP = 64;

/** A sent message's own bubble in the transcript. */
function homeOf(scroller: HTMLElement, id: string): HTMLElement | null {
	return scroller.querySelector<HTMLElement>(`[data-entry="${CSS.escape(id)}"] .kb-bubble`);
}

/**
 * Where a stacked bubble's home sits in the transcript, as an offset from the stacked bubble. A home scrolled out of
 * view would streak the message across the whole transcript, so it only drifts toward that side (up for a home above
 * the view, down for one below) and fades.
 */
function homeOffset(scroller: HTMLElement, home: HTMLElement | null, bubble: HTMLElement): Keyframe {
	const lift = (dy: number) => ({ transform: `translate(0px, ${dy}px)`, filter: "blur(4px)", opacity: 0 });
	if (!home) return lift(-OFFSCREEN_LIFT);
	const from = home.getBoundingClientRect();
	const box = scroller.getBoundingClientRect();
	if (from.bottom <= box.top) return lift(-OFFSCREEN_LIFT);
	if (from.top >= box.bottom) return lift(OFFSCREEN_LIFT);
	const to = bubble.getBoundingClientRect();
	return {
		transform: `translate(${from.right - to.right}px, ${from.top - to.top}px)`,
		filter: "blur(0px)",
		opacity: 1,
	};
}

/**
 * Flies the stacked bubbles out of (`direction: "in"`) or back into (`"out"`) the transcript. Flying in empties each
 * home spot as its message lifts off; flying out fills it again the moment the message lands, so a message is never
 * on screen twice. `emptied` collects the hidden homes so they can be restored however the stack goes away.
 */
function fly(
	list: HTMLElement,
	scroller: HTMLElement,
	direction: "in" | "out",
	emptied: Set<HTMLElement>,
): Promise<unknown> {
	const bubbles = [...list.querySelectorAll<HTMLElement>("[data-history-id]")];
	const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
	// No scrollbar flashing in while bubbles pass through the stack's edges.
	list.dataset.flying = "";
	const flights = Promise.allSettled(
		bubbles.map((bubble, i) => {
			const home = homeOf(scroller, bubble.dataset.historyId!);
			const away = homeOffset(scroller, home, bubble);
			const land = () => {
				if (!home) return;
				home.style.visibility = "";
				emptied.delete(home);
				bubble.style.visibility = "hidden";
			};
			if (direction === "in" && home) {
				home.style.visibility = "hidden";
				emptied.add(home);
			}
			const here = { transform: "translate(0px, 0px)", filter: "blur(0px)", opacity: 1 };
			if (reduced) {
				if (direction === "out") land();
				return Promise.resolve();
			}
			const frames = direction === "in" ? [away, here] : [here, away];
			// Opening: the newest message, at the bottom of the stack, moves first. Closing: all at once.
			const delay = direction === "in" ? Math.min((bubbles.length - 1 - i) * STAGGER_MS, 300) : 0;
			const flight = bubble.animate(frames, {
				duration: direction === "in" ? OPEN_MS : CLOSE_MS,
				delay,
				easing: FLY_EASE,
				fill: "both",
			}).finished;
			return direction === "out" ? flight.then(land) : flight;
		}),
	);
	return flights.then(() => delete list.dataset.flying);
}

/** The overlay over the transcript. Escape or a click outside the bubbles closes it. */
export function ChatHistory({ open, messages, scroller, color, onClose }: ChatHistoryProps) {
	const [shown, setShown] = useState(open);
	const [closing, setClosing] = useState(false);
	const list = useRef<HTMLOListElement>(null);
	const emptied = useRef(new Set<HTMLElement>());
	// Whatever happens to the stack (another chat, unmount), the transcript gets its messages back.
	useEffect(
		() => () => {
			for (const home of emptied.current) home.style.visibility = "";
			emptied.current.clear();
		},
		[],
	);

	// Layout effects from here on: the backdrop starts fading on the frame `closing` renders, so the messages have to
	// lift off on that same frame. A plain effect runs after paint and left them sitting in the stack for ~3 frames.
	useLayoutEffect(() => {
		if (open) {
			setShown(true);
			setClosing(false);
		} else if (shown) setClosing(true);
	}, [open, shown]);

	// Fly in once mounted, then focus the newest message.
	useLayoutEffect(() => {
		if (!shown || closing || !list.current || !scroller.current) return;
		// Leave the message box clear under the stack: from its top edge to the bottom of the transcript area.
		const composer = scroller.current.parentElement?.querySelector<HTMLElement>(
			'[data-ref="composer-dock"] .kb-composer',
		);
		if (composer) {
			const gap = scroller.current.getBoundingClientRect().bottom - composer.getBoundingClientRect().top;
			list.current.style.setProperty("--kb-history-composer", `${Math.max(0, gap)}px`);
		}
		list.current.scrollTop = list.current.scrollHeight;
		void fly(list.current, scroller.current, "in", emptied.current);
		list.current.querySelector<HTMLButtonElement>("li:last-child button")?.focus({ preventScroll: true });
	}, [shown, closing, scroller]);

	// While the stack is up, the dimmed transcript behind it is out of reach of Tab and screen readers.
	useEffect(() => {
		const el = scroller.current;
		if (!el) return;
		el.inert = shown && !closing;
		return () => {
			el.inert = false;
		};
	}, [shown, closing, scroller]);

	// Fly home, then unmount.
	useLayoutEffect(() => {
		if (!closing || !list.current || !scroller.current) return;
		let live = true;
		void fly(list.current, scroller.current, "out", emptied.current).then(() => {
			for (const home of emptied.current) home.style.visibility = "";
			emptied.current.clear();
			if (!live) return;
			setShown(false);
			setClosing(false);
		});
		return () => {
			live = false;
		};
	}, [closing, scroller]);

	if (!shown) return null;

	// Jump (not scroll) the transcript so the picked message sits just under the header, then fly everything home.
	const pick = (id: string) => {
		const el = scroller.current;
		const target = el?.querySelector<HTMLElement>(`[data-entry="${CSS.escape(id)}"]`);
		if (el && target) {
			el.scrollTop += target.getBoundingClientRect().top - el.getBoundingClientRect().top - PICK_TOP;
		}
		onClose();
	};

	return (
		<div
			className="kb-history"
			data-state={closing ? "closing" : "open"}
			onPointerDown={(event) => {
				if (!(event.target as HTMLElement).closest("[data-history-id]")) onClose();
			}}
			onKeyDown={(event) => {
				if (event.key !== "Escape") return;
				event.stopPropagation();
				onClose();
				document.querySelector<HTMLElement>('[data-ref="history-toggle"]')?.focus();
			}}
		>
			<div className="kb-history__backdrop" aria-hidden />
			<ol ref={list} className="kb-history__list" aria-label="Your messages">
				{messages.map((message) => (
					<li key={message.id} className="kb-entry--user">
						<button
							type="button"
							// The same bubble as its home in the transcript, so the flight never changes its shape.
							className="kb-bubble kb-history__bubble"
							data-history-id={message.id}
							data-bot-color={color}
							onClick={() => pick(message.id)}
						>
							{message.text.trim() || "Attachment"}
						</button>
					</li>
				))}
			</ol>
		</div>
	);
}
