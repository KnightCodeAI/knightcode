// Pill tabs: a list of triggers and the panel of the selected one. One pill slides between the tabs, with a clipped copy
// of the labels riding on it (motion.css).
import { Tabs as TabsPrimitive } from "radix-ui";
import { type ReactNode, type RefObject, useLayoutEffect, useRef } from "react";
import { cx } from "./cx.ts";

export interface TabItem {
	value: string;
	label: ReactNode;
	content?: ReactNode;
}

export interface TabsProps {
	items: TabItem[];
	value: string;
	onValueChange: (value: string) => void;
	/** Accessible name of the tab list. */
	label: string;
	/** `sm`: 26 px pills (detail panes); `md`: 28 px pills (settings). */
	size?: "sm" | "md";
	className?: string;
	listClassName?: string;
	/** `data-ref` names for the list and the tabs, for screenshot comparisons. */
	refs?: { list?: string; active?: string; inactive?: string };
}

/** Writes the selected tab's box onto the list as the custom properties the sliding pill reads. */
function useSlidingPill(list: RefObject<HTMLDivElement | null>, value: string) {
	useLayoutEffect(() => {
		const el = list.current;
		if (!el) return;
		const measure = () => {
			const tab = el.querySelector<HTMLElement>(':scope > [role="tab"][data-state="active"]');
			if (!tab) return;
			el.style.setProperty("--kb-tab-left", `${tab.offsetLeft}px`);
			el.style.setProperty("--kb-tab-top", `${tab.offsetTop}px`);
			el.style.setProperty("--kb-tab-width", `${tab.offsetWidth}px`);
			el.style.setProperty("--kb-tab-height", `${tab.offsetHeight}px`);
			el.dataset.measured = "";
		};
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(el);
		return () => observer.disconnect();
	}, [list, value]);
}

/** Tabs whose panels render only when selected. */
export function Tabs({ items, value, onValueChange, label, size = "sm", className, listClassName, refs }: TabsProps) {
	const list = useRef<HTMLDivElement>(null);
	useSlidingPill(list, value);
	const tabClass = cx("kb-tabs__tab", size === "md" && "kb-tabs__tab--md");
	return (
		<TabsPrimitive.Root className={className} value={value} onValueChange={onValueChange}>
			<TabsPrimitive.List
				ref={list}
				className={cx("kb-tabs__list", "kb-tabs__list--sliding", listClassName)}
				aria-label={label}
				data-ref={refs?.list}
			>
				<span className="kb-tabs__indicator" aria-hidden />
				{items.map((item) => (
					<TabsPrimitive.Trigger
						key={item.value}
						value={item.value}
						data-ref={item.value === value ? refs?.active : refs?.inactive}
						className={tabClass}
					>
						{item.label}
					</TabsPrimitive.Trigger>
				))}
				<span className="kb-tabs__overlay" aria-hidden>
					{items.map((item) => (
						<span key={item.value} className={tabClass}>
							{item.label}
						</span>
					))}
				</span>
			</TabsPrimitive.List>
			{items.map(
				(item) =>
					item.content !== undefined && (
						<TabsPrimitive.Content key={item.value} value={item.value}>
							{item.content}
						</TabsPrimitive.Content>
					),
			)}
		</TabsPrimitive.Root>
	);
}
