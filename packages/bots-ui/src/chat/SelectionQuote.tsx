// A Quote button that floats over text selected inside one message, so a part of a reply can be quoted directly.
import { type RefObject, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Quote } from "../icons/index.ts";
import { useLayer } from "../primitives/layer.tsx";

type Shown = { text: string; x: number; y: number; below: boolean };

/** Watches the selection inside `scroller` and offers Quote while it lies within one message bubble. */
export function SelectionQuote({
	scroller,
	onQuote,
}: {
	scroller: RefObject<HTMLDivElement | null>;
	onQuote: (text: string) => void;
}) {
	const layer = useLayer();
	const [shown, setShown] = useState<Shown>();
	useEffect(() => {
		// Hidden while a pointer drags the selection out, so the button does not chase the cursor.
		let dragging = false;
		const update = () => setShown(dragging ? undefined : measure(scroller.current));
		const down = () => {
			dragging = true;
			setShown(undefined);
		};
		const up = () => {
			dragging = false;
			update();
		};
		const el = scroller.current;
		document.addEventListener("selectionchange", update);
		el?.addEventListener("pointerdown", down);
		document.addEventListener("pointerup", up);
		el?.addEventListener("scroll", update, { passive: true });
		return () => {
			document.removeEventListener("selectionchange", update);
			el?.removeEventListener("pointerdown", down);
			document.removeEventListener("pointerup", up);
			el?.removeEventListener("scroll", update);
		};
	}, [scroller]);
	if (!shown) return null;
	return createPortal(
		<button
			type="button"
			className="kb-floating kb-selection-quote"
			data-ref="selection-quote"
			data-below={shown.below ? "" : undefined}
			style={{ left: shown.x, top: shown.y }}
			// Keeps the selection: pressing a button would otherwise collapse it before the click.
			onPointerDown={(event) => event.preventDefault()}
			onClick={() => {
				onQuote(shown.text);
				window.getSelection()?.removeAllRanges();
				setShown(undefined);
			}}
		>
			<Quote size={14} strokeWidth={1.75} />
			Quote
		</button>,
		layer ?? document.body,
	);
}

/** Space kept clear above the selection for the floating header pill. */
const TOP_CLEARANCE = 96;

/** Where the button goes for the current selection, or undefined when it is empty or not inside one bubble. */
function measure(scroller: HTMLDivElement | null): Shown | undefined {
	const selection = window.getSelection();
	if (!scroller || !selection || selection.isCollapsed || selection.rangeCount === 0) return undefined;
	const text = selection.toString().trim();
	const range = selection.getRangeAt(0);
	const common = range.commonAncestorContainer;
	const bubble = (common.nodeType === Node.ELEMENT_NODE ? (common as Element) : common.parentElement)?.closest(
		'[data-ref="message"]',
	);
	if (!text || !bubble || !scroller.contains(bubble)) return undefined;
	const rect = range.getBoundingClientRect();
	// Touch screens put their own copy menu above the selection; ours goes under it there, and when the top is covered.
	const below = matchMedia("(pointer: coarse)").matches || rect.top < TOP_CLEARANCE;
	const x = Math.min(Math.max(rect.left + rect.width / 2, 48), window.innerWidth - 48);
	return { text, x, y: below ? rect.bottom : rect.top, below };
}
