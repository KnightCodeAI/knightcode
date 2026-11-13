// Chromium no longer restyles a scrollbar on its box's :hover, but does on an attribute change: the boxes under the
// pointer carry data-scroll-hover, and primitives.css shows their thumbs (the measured hover-only scrollbar).

/** Marks the scrollable boxes under the pointer until it leaves them; returns the cleanup. */
export function trackScrollHover(doc: Document = document): () => void {
	let marked: Element[] = [];
	const mark = (target: EventTarget | null) => {
		const next: Element[] = [];
		for (let el = target instanceof Element ? target : null; el; el = el.parentElement)
			if (el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth) next.push(el);
		for (const el of marked) if (!next.includes(el)) el.removeAttribute("data-scroll-hover");
		for (const el of next) el.setAttribute("data-scroll-hover", "");
		marked = next;
	};
	const over = (event: PointerEvent) => mark(event.target);
	// Leaving the window: nothing is under the pointer.
	const out = (event: PointerEvent) => event.relatedTarget === null && mark(null);
	doc.addEventListener("pointerover", over);
	doc.addEventListener("pointerout", out);
	return () => {
		doc.removeEventListener("pointerover", over);
		doc.removeEventListener("pointerout", out);
		mark(null);
	};
}
