// The look of who has the bot's screen, drawn over it (its frame's screen box) and never taking a click. While the bot
// is in control: a light that flows around the screen's edge, a dark grain rising from the bottom, and a field of dots
// that ripples up from the bottom and lights up in a trail behind the bot's pointer. When the owner takes over, the dots
// and grain fade and the edge thins to a steady line; when the bot asks them to take over, the edge glows amber. Each
// change takes 700 ms on the reference's curve. With reduced motion the field holds still and nothing flows.
import { useEffect, useRef } from "react";
import { type BotCursor as Cursor, cursorKey } from "../state/cursor.ts";
import { useStore } from "../state/store.ts";
import type { ControlMode } from "./agent-control.ts";

const SCREEN = { width: 1280, height: 800 };
/** How many of the pointer's recent places light the dots behind it. */
const TRAIL = 15;
/** The field redraws at most this often: enough for its slow ripple, light on a laptop's battery. */
const FRAME_MS = 1000 / 30;

export function AgentLayer({ botId, mode, compact }: { botId: string; mode: ControlMode; compact?: boolean }) {
	return (
		<div className="kb-agent" data-mode={mode} data-compact={compact || undefined} aria-hidden="true">
			<span className="kb-agent__tint" />
			<DotField botId={botId} on={mode === "agent"} compact={compact ?? false} />
			<span className="kb-agent__glow" />
		</div>
	);
}

/** One dot's brightness at (x, y) of a w x h field, `t` seconds in, with `trail` the pointer's recent places. */
export function dotAlpha(
	x: number,
	y: number,
	h: number,
	t: number,
	trail: readonly { x: number; y: number; w: number }[],
	sigma: number,
): number {
	const v = y / h;
	// Strongest at the bottom, gone by a third of the way down from the top.
	const rise = smooth(0.3, 1, v);
	// A swell travelling up from the bottom edge.
	const wave = 0.5 + 0.5 * Math.sin((1 - v) * 16 - t * 2.1);
	let alpha = rise * (0.2 + 0.5 * wave * wave * wave);
	for (const point of trail) {
		const dx = x - point.x;
		const dy = y - point.y;
		alpha += point.w * Math.exp(-(dx * dx + dy * dy) / (2 * sigma * sigma));
	}
	return Math.min(0.9, alpha);
}

function smooth(edge0: number, edge1: number, x: number): number {
	const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
	return t * t * (3 - 2 * t);
}

const reducedMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * The dot field on a canvas, drawn while the bot is in control. When it stops, the last frame stays on the canvas while
 * the canvas fades out.
 */
function DotField({ botId, on, compact }: { botId: string; on: boolean; compact: boolean }) {
	const store = useStore();
	const canvas = useRef<HTMLCanvasElement>(null);
	useEffect(() => {
		const element = canvas.current;
		const context = element?.getContext("2d");
		if (!on || !element || !context) return;
		const spacing = compact ? 7 : 11;
		const size = compact ? 1.2 : 1.8;
		const sigma = compact ? 14 : 30;
		const still = reducedMotion();
		let width = 0;
		let height = 0;
		const fit = () => {
			const box = element.getBoundingClientRect();
			const ratio = Math.min(2, window.devicePixelRatio || 1);
			width = box.width;
			height = box.height;
			element.width = Math.round(width * ratio);
			element.height = Math.round(height * ratio);
			context.setTransform(ratio, 0, 0, ratio, 0, 0);
		};
		fit();
		const observer = new ResizeObserver(() => {
			fit();
			if (still) draw(0);
		});
		observer.observe(element);
		// The pointer's place on the field glides toward where the bot pointed, as the drawn pointer does.
		let pointer: { x: number; y: number } | undefined;
		const trail: { x: number; y: number; w: number }[] = [];
		const started = performance.now();
		let last = 0;
		let lastTrail = 0;
		let frame = 0;
		const draw = (now: number) => {
			const t = (now - started) / 1000;
			context.clearRect(0, 0, width, height);
			// The agent's blue: it reads over light pages and dark ones alike.
			context.fillStyle = "rgb(38, 138, 250)";
			for (let y = spacing / 2; y < height; y += spacing)
				for (let x = spacing / 2; x < width; x += spacing) {
					const alpha = dotAlpha(x, y, height, still ? 1.2 : t, trail, sigma);
					if (alpha < 0.015) continue;
					context.globalAlpha = alpha;
					context.fillRect(x - size / 2, y - size / 2, size, size);
				}
			context.globalAlpha = 1;
		};
		const tick = (now: number) => {
			frame = requestAnimationFrame(tick);
			if (document.hidden) return;
			const target = store.peek<Cursor>(cursorKey(botId));
			if (target) {
				const goal = { x: (target.x / SCREEN.width) * width, y: (target.y / SCREEN.height) * height };
				const step = 1 - Math.exp(-(now - (last || now)) / 110);
				pointer = pointer
					? { x: pointer.x + (goal.x - pointer.x) * step, y: pointer.y + (goal.y - pointer.y) * step }
					: goal;
			}
			if (now - last < FRAME_MS) return;
			last = now;
			if (pointer && now - lastTrail > 40) {
				lastTrail = now;
				trail.unshift({ ...pointer, w: 0 });
				trail.length = Math.min(trail.length, TRAIL);
				trail.forEach((point, index) => (point.w = 0.18 * (1 - index / TRAIL) ** 1.5));
			}
			draw(now);
		};
		if (still) draw(0);
		else frame = requestAnimationFrame(tick);
		return () => {
			cancelAnimationFrame(frame);
			observer.disconnect();
		};
	}, [on, botId, compact, store]);
	return <canvas ref={canvas} className="kb-agent__dots" />;
}
