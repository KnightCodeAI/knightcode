// A horizontal slider whose thumb squashes and stretches with drag speed (up to about 1.3 x 0.85 at a quick drag) and
// springs back round on release.
import { type KeyboardEvent, type PointerEvent, useEffect, useRef } from "react";
import { cx } from "./cx.ts";

export interface SliderProps {
	value: number;
	onValueChange: (value: number) => void;
	min?: number;
	max?: number;
	step?: number;
	/** The accessible name. */
	label: string;
	/** Spoken value, e.g. "40%". Defaults to the number. */
	valueText?: (value: number) => string;
	disabled?: boolean;
	className?: string;
}

const THUMB = 20;
// Stretch per px/ms of thumb speed, and its cap; a spring carries the stretch so it builds and settles smoothly.
const STRETCH_PER_SPEED = 0.55;
const MAX_STRETCH = 0.32;
const STIFFNESS = 520;
const DAMPING = 24;

/** Runs the squash-and-stretch spring on `blob` from the thumb's on-screen motion. */
function useSquash(thumb: React.RefObject<HTMLDivElement | null>, blob: React.RefObject<HTMLSpanElement | null>) {
	const state = useRef({ dragging: false, frame: 0, x: 0, t: 0, s: 0, v: 0, target: 0 });
	const kick = () => {
		const st = state.current;
		if (st.frame) return;
		st.t = performance.now();
		st.x = thumb.current?.getBoundingClientRect().left ?? 0;
		const tick = (now: number) => {
			const dt = Math.min(32, now - st.t) || 16;
			const x = thumb.current?.getBoundingClientRect().left ?? st.x;
			const speed = Math.abs(x - st.x) / dt;
			st.x = x;
			st.t = now;
			const goal = st.dragging ? Math.min(MAX_STRETCH, speed * STRETCH_PER_SPEED) : 0;
			// Ease the goal itself so one fast frame does not jolt the thumb.
			st.target += (goal - st.target) * 0.35;
			const accel = STIFFNESS * (st.target - st.s) - DAMPING * st.v;
			st.v += (accel * dt) / 1000;
			st.s += (st.v * dt) / 1000;
			const sx = 1 + st.s;
			if (blob.current) blob.current.style.transform = `scale(${sx}, ${sx ** -0.65})`;
			const resting = !st.dragging && Math.abs(st.s) < 0.002 && Math.abs(st.v) < 0.01;
			if (resting) {
				if (blob.current) blob.current.style.transform = "";
				st.frame = 0;
				st.s = 0;
				st.v = 0;
				return;
			}
			st.frame = requestAnimationFrame(tick);
		};
		st.frame = requestAnimationFrame(tick);
	};
	useEffect(() => () => cancelAnimationFrame(state.current.frame), []);
	return {
		start: () => {
			state.current.dragging = true;
			kick();
		},
		stop: () => {
			state.current.dragging = false;
			kick();
		},
	};
}

/** A slider over [min, max]; arrow keys step, Page keys take ten steps, Home and End jump to the ends. */
export function Slider({
	value,
	onValueChange,
	min = 0,
	max = 100,
	step = 1,
	label,
	valueText,
	disabled,
	className,
}: SliderProps) {
	const root = useRef<HTMLDivElement>(null);
	const thumb = useRef<HTMLDivElement>(null);
	const blob = useRef<HTMLSpanElement>(null);
	const dragging = useRef<number | undefined>(undefined);
	const squash = useSquash(thumb, blob);
	const clamp = (v: number) => Math.min(max, Math.max(min, Math.round((v - min) / step) * step + min));
	const fraction = max === min ? 0 : (clamp(value) - min) / (max - min);

	const fromPointer = (clientX: number) => {
		const rect = root.current?.getBoundingClientRect();
		if (!rect) return;
		const usable = rect.width - THUMB;
		const p = usable > 0 ? (clientX - rect.left - THUMB / 2) / usable : 0;
		const next = clamp(min + Math.min(1, Math.max(0, p)) * (max - min));
		if (next !== value) onValueChange(next);
	};
	const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
		if (disabled || event.button !== 0) return;
		dragging.current = event.pointerId;
		try {
			event.currentTarget.setPointerCapture(event.pointerId);
		} catch {
			// Capture is a nicety; the drag still follows moves over the slider without it.
		}
		thumb.current?.focus();
		fromPointer(event.clientX);
		squash.start();
	};
	const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
		if (dragging.current === event.pointerId) fromPointer(event.clientX);
	};
	const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
		if (dragging.current !== event.pointerId) return;
		dragging.current = undefined;
		if (event.currentTarget.hasPointerCapture(event.pointerId))
			event.currentTarget.releasePointerCapture(event.pointerId);
		squash.stop();
	};
	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		const moves: Record<string, number> = {
			ArrowRight: step,
			ArrowUp: step,
			ArrowLeft: -step,
			ArrowDown: -step,
			PageUp: step * 10,
			PageDown: -step * 10,
		};
		let next: number | undefined;
		if (event.key in moves) next = clamp(value + moves[event.key]!);
		else if (event.key === "Home") next = min;
		else if (event.key === "End") next = max;
		if (next === undefined) return;
		event.preventDefault();
		if (next !== value) onValueChange(next);
	};

	return (
		<div
			ref={root}
			className={cx("kb-slider", className)}
			data-disabled={disabled || undefined}
			onPointerDown={onPointerDown}
			onPointerMove={onPointerMove}
			onPointerUp={onPointerUp}
			onPointerCancel={onPointerUp}
			style={{ "--kb-slider-p": fraction } as React.CSSProperties}
		>
			<span className="kb-slider__rail">
				<span className="kb-slider__fill" />
			</span>
			<div
				ref={thumb}
				className="kb-slider__thumb"
				role="slider"
				tabIndex={disabled ? -1 : 0}
				aria-label={label}
				aria-valuemin={min}
				aria-valuemax={max}
				aria-valuenow={clamp(value)}
				aria-valuetext={valueText?.(clamp(value))}
				aria-disabled={disabled || undefined}
				aria-orientation="horizontal"
				onKeyDown={onKeyDown}
			>
				<span ref={blob} className="kb-slider__blob" />
			</div>
		</div>
	);
}
