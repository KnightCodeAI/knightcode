// Filter chips: toggle pills where neighbouring chips that are on close the gap between them and merge into one pill.
import type { ReactNode } from "react";
import { cx } from "./cx.ts";

export interface FilterChip {
	value: string;
	label: ReactNode;
	count?: number;
}

export interface FilterChipsProps {
	chips: FilterChip[];
	value: string[];
	onValueChange: (value: string[]) => void;
	/** The accessible name. */
	label: string;
	className?: string;
}

/** A row of chips; `value` lists the ones that are on. */
export function FilterChips({ chips, value, onValueChange, label, className }: FilterChipsProps) {
	const on = new Set(value);
	const toggle = (chip: string) =>
		onValueChange(
			on.has(chip) ? value.filter((v) => v !== chip) : chips.map((c) => c.value).filter((v) => v === chip || on.has(v)),
		);
	return (
		<div className={cx("kb-filter-chips", className)} role="group" aria-label={label}>
			{chips.map((chip, i) => {
				const pressed = on.has(chip.value);
				const joinPrev = pressed && i > 0 && on.has(chips[i - 1]!.value);
				const joinNext = pressed && i < chips.length - 1 && on.has(chips[i + 1]!.value);
				return (
					<button
						key={chip.value}
						type="button"
						className="kb-filter-chip"
						aria-pressed={pressed}
						data-join-prev={joinPrev || undefined}
						data-join-next={joinNext || undefined}
						onClick={() => toggle(chip.value)}
					>
						<span className="kb-filter-chip__label">{chip.label}</span>
						{chip.count !== undefined && <span className="kb-filter-chip__count">{chip.count}</span>}
					</button>
				);
			})}
		</div>
	);
}
