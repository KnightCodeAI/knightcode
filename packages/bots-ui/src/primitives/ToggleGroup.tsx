// A row of joined toggle buttons, one or several on at a time (alignment, view modes, formatting).
import { ToggleGroup as TogglePrimitive } from "radix-ui";
import type { ReactNode } from "react";
import { cx } from "./cx.ts";

export interface ToggleGroupItem {
	value: string;
	/** Visible content; icon-only items need `label`. */
	children: ReactNode;
	label?: string;
	disabled?: boolean;
}

interface Common {
	items: ToggleGroupItem[];
	/** The accessible name. */
	label: string;
	className?: string;
}

export type ToggleGroupProps = Common &
	(
		| { type: "single"; value: string; onValueChange: (value: string) => void }
		| { type: "multiple"; value: string[]; onValueChange: (value: string[]) => void }
	);

/** Hover tints an item, on holds the fill; both ease over 150ms. */
export function ToggleGroup(props: ToggleGroupProps) {
	const { items, label, className } = props;
	const children = items.map((item) => (
		<TogglePrimitive.Item
			key={item.value}
			value={item.value}
			aria-label={item.label}
			disabled={item.disabled}
			className="kb-toggle-group__item"
		>
			{item.children}
		</TogglePrimitive.Item>
	));
	const rootClass = cx("kb-toggle-group", className);
	if (props.type === "single") {
		return (
			<TogglePrimitive.Root
				type="single"
				className={rootClass}
				aria-label={label}
				value={props.value}
				// A single group always keeps one item on, as a segmented control does.
				onValueChange={(next) => next && props.onValueChange(next)}
			>
				{children}
			</TogglePrimitive.Root>
		);
	}
	return (
		<TogglePrimitive.Root
			type="multiple"
			className={rootClass}
			aria-label={label}
			value={props.value}
			onValueChange={props.onValueChange}
		>
			{children}
		</TogglePrimitive.Root>
	);
}
