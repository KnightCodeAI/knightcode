// The bot's own pointer drawn over its screen preview (measured from the reference): it glides to each point the bot
// acts on and pulses on a click, once the glide has landed. Positions are in the computer's 1280x800 screen pixels.
import { useCallback, useState } from "react";
import { type BotCursor as Cursor, cursorKey } from "../state/cursor.ts";
import { useLive } from "../state/store.ts";

const SCREEN = { width: 1280, height: 800 };
/** How long a glide takes; a click waits for it before pulsing. */
const GLIDE_MS = 500;

/** The pointer's scale for a screen `width` px wide: legible in the small preview, not huge in a large one. */
export function cursorScale(width: number): number {
	return Math.min(1.8, Math.max(0.75, (width / SCREEN.width) * 2.85));
}

/** Fills its (screen-sized) parent; draws nothing until the bot has pointed somewhere. */
export function BotCursor({ botId }: { botId: string }) {
	const cursor = useLive<Cursor>(cursorKey(botId));
	const [size, setSize] = useState<{ w: number; h: number }>();
	const measure = useCallback((element: HTMLDivElement | null) => {
		if (!element) return;
		const observer = new ResizeObserver(() => {
			const box = element.getBoundingClientRect();
			setSize((current) =>
				current?.w === box.width && current.h === box.height ? current : { w: box.width, h: box.height },
			);
		});
		observer.observe(element);
		return () => observer.disconnect();
	}, []);
	const visible = cursor !== undefined && size !== undefined;
	const x = visible ? (cursor.x / SCREEN.width) * size.w : 0;
	const y = visible ? (cursor.y / SCREEN.height) * size.h : 0;
	const press =
		visible && cursor.click
			? { key: cursor.clickSeq, delay: Math.max(0, GLIDE_MS - (cursor.msSinceMove ?? GLIDE_MS)) }
			: undefined;
	return (
		<div className="kb-bot-cursor" aria-hidden="true" ref={measure}>
			<span
				className="kb-bot-cursor__pointer"
				data-visible={visible || undefined}
				data-gliding={(cursor?.seq ?? 0) > 1 || undefined}
				style={{ transform: `translate(${x}px, ${y}px) scale(${size ? cursorScale(size.w) : 1})` }}
			>
				<svg
					key={press?.key ?? "rest"}
					className="kb-bot-cursor__glyph"
					data-pressed={press ? true : undefined}
					style={press ? { animationDelay: `${press.delay}ms` } : undefined}
					viewBox="0 0 24 24"
					fill="none"
				>
					<path d={ARROW} fill="white" stroke="white" strokeWidth="1.5" strokeLinejoin="round" />
					<path d={ARROW} fill="black" />
				</svg>
			</span>
		</div>
	);
}

/** A pointer arrow with its tip at (3, 3), which lands on the point once the glyph is offset. */
const ARROW = "M3.2 2.3a.7.7 0 0 0-.9.9l6.4 17.9a.7.7 0 0 0 1.3 0l2.6-6.9a1 1 0 0 1 .6-.6l6.9-2.6a.7.7 0 0 0 0-1.3z";
