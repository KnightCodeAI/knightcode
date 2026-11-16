// Dropdown menus: a trigger, then items, separators and groups on a floating surface.
import { ChevronRight } from "../icons/index.ts";
import { DropdownMenu } from "radix-ui";
import type { ReactElement, ReactNode } from "react";
import { cx } from "./cx.ts";
import { useLayer } from "./layer.tsx";

export interface MenuProps {
	trigger: ReactElement;
	children: ReactNode;
	align?: "start" | "center" | "end";
	side?: "top" | "right" | "bottom" | "left";
	/** Accessible name of the menu. */
	label?: string;
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
	className?: string;
	/** On close focus returns to the trigger; prevent that when an item opened a panel of its own. */
	onCloseAutoFocus?: (event: Event) => void;
}

/** A menu opened by `trigger`. */
export function Menu({
	trigger,
	children,
	align = "start",
	side = "bottom",
	label,
	open,
	onOpenChange,
	className,
	onCloseAutoFocus,
}: MenuProps) {
	const layer = useLayer();
	return (
		<DropdownMenu.Root open={open} onOpenChange={onOpenChange}>
			<DropdownMenu.Trigger asChild>{trigger}</DropdownMenu.Trigger>
			<DropdownMenu.Portal container={layer}>
				<DropdownMenu.Content
					aria-label={label}
					className={cx("kb-floating", "kb-menu", className)}
					align={align}
					side={side}
					sideOffset={4}
					collisionPadding={8}
					onCloseAutoFocus={onCloseAutoFocus}
				>
					{children}
				</DropdownMenu.Content>
			</DropdownMenu.Portal>
		</DropdownMenu.Root>
	);
}

export interface MenuItemProps {
	children: ReactNode;
	icon?: ReactNode;
	/** Trailing text or icon, such as a count or a chevron. */
	hint?: ReactNode;
	onSelect?: () => void;
	disabled?: boolean;
	/** A destructive action: red label and icon. */
	danger?: boolean;
}

/** One action in a menu. */
export function MenuItem({ children, icon, hint, onSelect, disabled, danger }: MenuItemProps) {
	return (
		<DropdownMenu.Item
			className={cx("kb-menu__item", danger && "kb-menu__item--danger")}
			onSelect={onSelect}
			disabled={disabled}
		>
			{icon && <span className="kb-menu__item-icon">{icon}</span>}
			<span className="kb-menu__item-label">{children}</span>
			{hint && <span className="kb-menu__item-hint">{hint}</span>}
		</DropdownMenu.Item>
	);
}

/** An item that opens a submenu beside it (Support ›). */
export function MenuSub({ children, icon, label }: { children: ReactNode; icon?: ReactNode; label: ReactNode }) {
	const layer = useLayer();
	return (
		<DropdownMenu.Sub>
			<DropdownMenu.SubTrigger className="kb-menu__item">
				{icon && <span className="kb-menu__item-icon">{icon}</span>}
				<span className="kb-menu__item-label">{label}</span>
				<span className="kb-menu__item-hint" aria-hidden>
					<ChevronRight size={14} />
				</span>
			</DropdownMenu.SubTrigger>
			<DropdownMenu.Portal container={layer}>
				<DropdownMenu.SubContent className="kb-floating kb-menu" sideOffset={8} alignOffset={-6} collisionPadding={8}>
					{children}
				</DropdownMenu.SubContent>
			</DropdownMenu.Portal>
		</DropdownMenu.Sub>
	);
}

/** A hairline between groups of items. */
export function MenuSeparator() {
	return <DropdownMenu.Separator className="kb-menu__separator" />;
}
