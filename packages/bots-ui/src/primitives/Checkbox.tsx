// A checkbox whose tick draws itself in (350ms) and wipes back out (150ms) while the box fills.
import { Checkbox as CheckboxPrimitive } from "radix-ui";
import { type ReactNode, useId } from "react";
import { cx } from "./cx.ts";

export interface CheckboxProps {
	checked: boolean;
	onCheckedChange: (checked: boolean) => void;
	/** Shown beside the box; also the accessible name. Pass `ariaLabel` instead for a bare box. */
	label?: ReactNode;
	ariaLabel?: string;
	disabled?: boolean;
	className?: string;
}

/** The tick, drawn with a stroke dash so it can draw in. Shared by the multi-select rows. */
export function CheckMark() {
	return (
		<svg className="kb-checkbox__mark" viewBox="0 0 16 16" aria-hidden>
			<path d="M4 8.4 6.8 11.2 12 5" pathLength={1} />
		</svg>
	);
}

/** A checkbox with an optional label; the label row extends the hit area. */
export function Checkbox({ checked, onCheckedChange, label, ariaLabel, disabled, className }: CheckboxProps) {
	const id = useId();
	const box = (
		<CheckboxPrimitive.Root
			id={id}
			className={cx("kb-checkbox", !label && className)}
			checked={checked}
			onCheckedChange={(state) => onCheckedChange(state === true)}
			disabled={disabled}
			aria-label={label ? undefined : ariaLabel}
		>
			<CheckboxPrimitive.Indicator forceMount className="kb-checkbox__indicator">
				<CheckMark />
			</CheckboxPrimitive.Indicator>
		</CheckboxPrimitive.Root>
	);
	if (!label) return box;
	return (
		<div className={cx("kb-choice", className)} data-disabled={disabled || undefined}>
			{box}
			<label htmlFor={id} className="kb-choice__label">
				{label}
			</label>
		</div>
	);
}
