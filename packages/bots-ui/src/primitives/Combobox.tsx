// Searchable pickers: a combobox (type to filter, pick one) and a multi-select (pick several, shown as chips). Both
// open a listbox under the field that fades and grows in from 95%; the arrow keys move the highlight, Enter picks.
import { ChevronDown, X } from "../icons/index.ts";
import { Popover as PopoverPrimitive } from "radix-ui";
import { type KeyboardEvent, type ReactNode, useId, useMemo, useRef, useState } from "react";
import { CheckMark } from "./Checkbox.tsx";
import { cx } from "./cx.ts";
import { useLayer } from "./layer.tsx";

export interface ComboOption {
	value: string;
	label: string;
	/** Options with the same group are listed under that heading, in first-seen order. */
	group?: string;
}

interface ListState {
	open: boolean;
	setOpen: (open: boolean) => void;
	query: string;
	setQuery: (query: string) => void;
	active: number;
	setActive: (index: number) => void;
	visible: ComboOption[];
}

function useList(options: ComboOption[]): ListState {
	const [open, setOpenState] = useState(false);
	const [query, setQuery] = useState("");
	const [active, setActive] = useState(0);
	const visible = useMemo(() => {
		const q = query.trim().toLowerCase();
		return q ? options.filter((o) => o.label.toLowerCase().includes(q)) : options;
	}, [options, query]);
	const setOpen = (next: boolean) => {
		setOpenState(next);
		if (!next) setQuery("");
		setActive(0);
	};
	return { open, setOpen, query, setQuery: (q) => (setQuery(q), setActive(0)), active, setActive, visible };
}

/** Arrow keys, Enter and Escape for a field driving `list`. */
function keyHandler(list: ListState, pick: (option: ComboOption) => void) {
	return (event: KeyboardEvent<HTMLInputElement>) => {
		const count = list.visible.length;
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault();
			if (!list.open) return list.setOpen(true);
			if (count) list.setActive((list.active + (event.key === "ArrowDown" ? 1 : -1) + count) % count);
		} else if (event.key === "Enter" && list.open && list.visible[list.active]) {
			event.preventDefault();
			pick(list.visible[list.active]!);
		} else if (event.key === "Escape" && list.open) {
			event.preventDefault();
			list.setOpen(false);
		}
	};
}

/** The floating listbox shared by both pickers. */
function ListPopup({
	id,
	list,
	isSelected,
	pick,
	anchor,
	children,
	multiple,
}: {
	id: string;
	list: ListState;
	isSelected: (value: string) => boolean;
	pick: (option: ComboOption) => void;
	anchor: React.RefObject<HTMLDivElement | null>;
	children: ReactNode;
	multiple?: boolean;
}) {
	const layer = useLayer();
	let lastGroup: string | undefined;
	return (
		<PopoverPrimitive.Root open={list.open} onOpenChange={list.setOpen}>
			<PopoverPrimitive.Anchor asChild>{children}</PopoverPrimitive.Anchor>
			<PopoverPrimitive.Portal container={layer}>
				<PopoverPrimitive.Content
					className="kb-floating kb-pop kb-combo__content"
					align="start"
					sideOffset={6}
					collisionPadding={8}
					onOpenAutoFocus={(event) => event.preventDefault()}
					onCloseAutoFocus={(event) => event.preventDefault()}
					onInteractOutside={(event) => {
						if (anchor.current?.contains(event.target as Node)) event.preventDefault();
					}}
				>
					<div id={id} role="listbox" aria-multiselectable={multiple || undefined} className="kb-combo__list">
						{list.visible.length === 0 && <p className="kb-combo__empty">No matches</p>}
						{list.visible.map((option, i) => {
							const heading = option.group !== lastGroup ? option.group : undefined;
							lastGroup = option.group;
							const selected = isSelected(option.value);
							return (
								<div key={option.value} role="presentation">
									{heading && (
										<p className="kb-combo__group" role="presentation">
											{heading}
										</p>
									)}
									<div
										id={`${id}-${i}`}
										role="option"
										aria-selected={selected}
										data-highlighted={i === list.active || undefined}
										className={cx("kb-combo__option", multiple && "kb-combo__option--multi")}
										onPointerMove={() => list.active !== i && list.setActive(i)}
										onPointerDown={(event) => event.preventDefault()}
										onClick={() => pick(option)}
									>
										{multiple && (
											<span className="kb-checkbox" data-state={selected ? "checked" : "unchecked"} aria-hidden>
												<span className="kb-checkbox__indicator" data-state={selected ? "checked" : "unchecked"}>
													<CheckMark />
												</span>
											</span>
										)}
										<span className="kb-combo__option-label">{option.label}</span>
										{!multiple && <CheckMark />}
									</div>
								</div>
							);
						})}
					</div>
				</PopoverPrimitive.Content>
			</PopoverPrimitive.Portal>
		</PopoverPrimitive.Root>
	);
}

export interface ComboboxProps {
	value: string | undefined;
	onValueChange: (value: string) => void;
	options: ComboOption[];
	/** The accessible name. */
	label: string;
	placeholder?: string;
	className?: string;
}

/** Type to filter, pick one. The field shows the picked label while closed. */
export function Combobox({ value, onValueChange, options, label, placeholder, className }: ComboboxProps) {
	const list = useList(options);
	const id = useId();
	const field = useRef<HTMLDivElement>(null);
	const input = useRef<HTMLInputElement>(null);
	const selected = options.find((o) => o.value === value);
	const pick = (option: ComboOption) => {
		onValueChange(option.value);
		list.setOpen(false);
	};
	return (
		<ListPopup id={id} list={list} isSelected={(v) => v === value} pick={pick} anchor={field}>
			<div ref={field} className={cx("kb-combo", className)} data-open={list.open || undefined}>
				<input
					ref={input}
					className="kb-combo__input"
					role="combobox"
					aria-label={label}
					aria-expanded={list.open}
					aria-controls={id}
					aria-autocomplete="list"
					aria-activedescendant={list.open && list.visible.length ? `${id}-${list.active}` : undefined}
					placeholder={selected?.label ?? placeholder}
					value={list.open ? list.query : (selected?.label ?? "")}
					onChange={(event) => {
						list.setQuery(event.target.value);
						if (!list.open) list.setOpen(true);
					}}
					onClick={() => list.setOpen(true)}
					onKeyDown={keyHandler(list, pick)}
				/>
				<button
					type="button"
					className="kb-combo__toggle"
					tabIndex={-1}
					aria-label={list.open ? "Close" : "Open"}
					onClick={() => {
						list.setOpen(!list.open);
						input.current?.focus();
					}}
				>
					<ChevronDown size={14} strokeWidth={1.75} />
				</button>
			</div>
		</ListPopup>
	);
}

export interface MultiSelectProps {
	value: string[];
	onValueChange: (value: string[]) => void;
	options: ComboOption[];
	/** The accessible name. */
	label: string;
	placeholder?: string;
	className?: string;
}

/** Pick several; each pick becomes a chip in the field. Backspace in an empty field removes the last chip. */
export function MultiSelect({ value, onValueChange, options, label, placeholder, className }: MultiSelectProps) {
	const list = useList(options);
	const id = useId();
	const field = useRef<HTMLDivElement>(null);
	const input = useRef<HTMLInputElement>(null);
	const picked = new Set(value);
	const toggle = (option: ComboOption) =>
		onValueChange(picked.has(option.value) ? value.filter((v) => v !== option.value) : [...value, option.value]);
	const keys = keyHandler(list, toggle);
	return (
		<ListPopup id={id} list={list} isSelected={(v) => picked.has(v)} pick={toggle} anchor={field} multiple>
			<div
				ref={field}
				className={cx("kb-combo", "kb-combo--multi", className)}
				data-open={list.open || undefined}
				onClick={() => {
					input.current?.focus();
					list.setOpen(true);
				}}
			>
				{value.map((v) => {
					const option = options.find((o) => o.value === v);
					return (
						<span key={v} className="kb-combo__chip">
							{option?.label ?? v}
							<button
								type="button"
								className="kb-combo__chip-remove"
								aria-label={`Remove ${option?.label ?? v}`}
								onClick={(event) => {
									event.stopPropagation();
									onValueChange(value.filter((x) => x !== v));
								}}
							>
								<X size={11} strokeWidth={2} />
							</button>
						</span>
					);
				})}
				<input
					ref={input}
					className="kb-combo__input"
					role="combobox"
					aria-label={label}
					aria-expanded={list.open}
					aria-controls={id}
					aria-autocomplete="list"
					aria-activedescendant={list.open && list.visible.length ? `${id}-${list.active}` : undefined}
					placeholder={value.length ? undefined : placeholder}
					value={list.query}
					onChange={(event) => {
						list.setQuery(event.target.value);
						if (!list.open) list.setOpen(true);
					}}
					onKeyDown={(event) => {
						if (event.key === "Backspace" && !list.query && value.length) onValueChange(value.slice(0, -1));
						else keys(event);
					}}
				/>
			</div>
		</ListPopup>
	);
}
