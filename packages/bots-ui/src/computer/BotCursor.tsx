// The bot's own pointer drawn over its screen preview: an arrow in the agent's blue with a white edge. It glides to each
// point the bot acts on (2 ms a screen pixel, between 120 and 420 ms, quick off the mark and settling softly) and pulses
// on a click once the glide has landed. Positions are in the computer's 1280x800 screen pixels. While the bot is in
// control a pill beside it says what it is doing ("Clicking", "Opening github.com"); before it has pointed anywhere the
// pointer waits in the middle of the screen.
import { useCallback, useRef, useState } from "react";
import { type BotCursor as Cursor, cursorKey } from "../state/cursor.ts";
import { useLive } from "../state/store.ts";
import { GLIDE_EASE, glideMs } from "./agent-effect.ts";

const SCREEN = { width: 1280, height: 800 };

/** The pointer's scale for a screen `width` px wide: legible in the small preview, not huge in a large one. */
export function cursorScale(width: number): number {
	return Math.min(1.8, Math.max(0.75, (width / SCREEN.width) * 2.85));
}

/** Where the pointer waits before the bot has pointed anywhere: the middle of the screen. */
const PARKED: Pick<Cursor, "x" | "y" | "click" | "seq" | "clickSeq" | "msSinceMove"> = {
	x: SCREEN.width / 2,
	y: SCREEN.height / 2,
	click: false,
	seq: 0,
	clickSeq: 0,
	msSinceMove: null,
};

/**
 * Fills its (screen-sized) parent; draws nothing until the bot has pointed somewhere, unless `label` is given (the bot
 * is in control), which shows the pointer parked in the middle until it moves.
 */
export function BotCursor({ botId, label }: { botId: string; label?: string | undefined }) {
	const pointed = useLive<Cursor>(cursorKey(botId));
	const cursor = pointed ?? (label ? PARKED : undefined);
	// The last words stay while the pill fades out.
	const words = useRef(label);
	if (label) words.current = label;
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
	// Each new point's glide lasts by how far it goes.
	const glide = useRef<{ seq: number; x: number; y: number; ms: number }>(undefined);
	if (cursor && glide.current?.seq !== cursor.seq) {
		const from = glide.current;
		glide.current = {
			seq: cursor.seq,
			x: cursor.x,
			y: cursor.y,
			ms: from ? glideMs(Math.hypot(cursor.x - from.x, cursor.y - from.y)) : 0,
		};
	}
	const glideFor = glide.current?.ms ?? 0;
	const visible = cursor !== undefined && size !== undefined;
	const x = visible ? (cursor.x / SCREEN.width) * size.w : 0;
	const y = visible ? (cursor.y / SCREEN.height) * size.h : 0;
	const press =
		visible && cursor.click
			? { key: cursor.clickSeq, delay: Math.max(0, glideFor - (cursor.msSinceMove ?? glideFor)) }
			: undefined;
	const scale = size ? cursorScale(size.w) : 1;
	const gliding = (cursor?.seq ?? 0) > 1;
	const move = (fade: number) =>
		gliding ? { transition: `transform ${glideFor}ms ${GLIDE_EASE}, opacity ${fade}ms ease` } : {};
	return (
		<div className="kb-bot-cursor" aria-hidden="true" ref={measure}>
			<span
				className="kb-bot-cursor__pointer"
				data-visible={visible || undefined}
				data-gliding={gliding || undefined}
				style={{ transform: `translate(${x}px, ${y}px) scale(${scale})`, ...move(90) }}
			>
				<svg
					key={press?.key ?? "rest"}
					className="kb-bot-cursor__glyph"
					data-pressed={press ? true : undefined}
					style={press ? { animationDelay: `${press.delay}ms` } : undefined}
					viewBox="0 0 24 24"
					fill="none"
				>
					<path d={ARROW} fill="white" stroke="white" strokeWidth="3" strokeLinejoin="round" />
					<path d={ARROW} className="kb-bot-cursor__fill" />
				</svg>
			</span>
			{/* Beside the pointer's tail, unscaled so it reads the same in the small frame and the full view. */}
			<span
				className="kb-bot-cursor__label"
				data-visible={(visible && label !== undefined) || undefined}
				data-gliding={gliding || undefined}
				style={{ transform: `translate(${x + 13 * scale}px, ${y + 17 * scale}px)`, ...move(200) }}
			>
				{words.current && (
					<span key={words.current} className="kb-bot-cursor__words">
						{words.current}
					</span>
				)}
			</span>
		</div>
	);
}

/** A pointer arrow with its tip at (3, 3), which lands on the point once the glyph is offset. */
const ARROW = "M3.2 2.3a.7.7 0 0 0-.9.9l6.4 17.9a.7.7 0 0 0 1.3 0l2.6-6.9a1 1 0 0 1 .6-.6l6.9-2.6a.7.7 0 0 0 0-1.3z";
