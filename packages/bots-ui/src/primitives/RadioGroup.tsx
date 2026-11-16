// A set of mutually exclusive options. Choosing one sends the dot over from the previous choice along a short
// sideways arc on a spring, fading in as it leaves.
import { RadioGroup as RadioPrimitive } from "radix-ui";
import { type ReactNode, type RefObject, useLayoutEffect, useRef } from "react";
import { cx } from "./cx.ts";

export interface RadioOption {
	value: string;
	label: ReactNode;
	disabled?: boolean;
}

export interface RadioGroupProps {
	value: string;
	onValueChange: (value: string) => void;
	options: RadioOption[];
	/** The accessible name. */
	label: string;
	orientation?: "vertical" | "horizontal";
	className?: string;
}

// Progress along the path over time, as measured on the reference radio: [ms, 0..1]. It settles in about 180ms.
const PATH: [number, number][] = [
	[0, 0],
	[14, 0.03],
	[28, 0.15],
	[42, 0.31],
	[56, 0.48],
	[70, 0.62],
	[83, 0.75],
	[97, 0.84],
	[111, 0.91],
	[125, 0.95],
	[150, 0.985],
	[180, 1],
];
const DURATION = 180;

/** Animates the newly mounted dot from where the old one was. */
function useTravellingDot(root: RefObject<HTMLDivElement | null>, value: string) {
	const last = useRef<DOMRect | null>(null);
	useLayoutEffect(() => {
		const item = root.current?.querySelector<HTMLElement>('[role="radio"][data-state="checked"]');
		const dot = item?.querySelector<HTMLElement>(".kb-radio__dot");
		const rect = item?.getBoundingClientRect() ?? null;
		const from = last.current;
		last.current = rect;
		if (!dot || !rect || !from || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
		const dx = from.left - rect.left;
		const dy = from.top - rect.top;
		const distance = Math.hypot(dx, dy);
		if (distance < 1) return;
		// The arc bows to one side of the line of travel, by 30% of its length at the midpoint.
		const bow = distance * 0.3;
		const px = -dy / distance;
		const py = dx / distance;
		const frames = PATH.map(([t, p]) => {
			const rest = 1 - p;
			const side = bow * Math.sin(Math.PI * p);
			return {
				offset: t / DURATION,
				transform: `translate(${dx * rest + px * side}px, ${dy * rest + py * side}px)`,
				// It fades in over the first 60ms of the trip.
				opacity: Math.min(1, t / 60),
			};
		});
		dot.animate(frames, { duration: DURATION, easing: "linear" });
	}, [root, value]);
}

/** Radio buttons with their labels; the whole row is clickable. */
export function RadioGroup({
	value,
	onValueChange,
	options,
	label,
	orientation = "vertical",
	className,
}: RadioGroupProps) {
	const root = useRef<HTMLDivElement>(null);
	useTravellingDot(root, value);
	return (
		<RadioPrimitive.Root
			ref={root}
			className={cx("kb-radio-group", orientation === "horizontal" && "kb-radio-group--row", className)}
			value={value}
			onValueChange={onValueChange}
			aria-label={label}
			orientation={orientation}
		>
			{options.map((option) => {
				const id = `kb-radio-${label}-${option.value}`.replace(/\s+/g, "-");
				return (
					<div key={option.value} className="kb-choice" data-disabled={option.disabled || undefined}>
						<RadioPrimitive.Item id={id} value={option.value} disabled={option.disabled} className="kb-radio">
							{/* A plain dot, shown by CSS when checked, so it exists in the commit that moves it. */}
							<span className="kb-radio__dot" aria-hidden />
						</RadioPrimitive.Item>
						<label htmlFor={id} className="kb-choice__label">
							{option.label}
						</label>
					</div>
				);
			})}
		</RadioPrimitive.Root>
	);
}
