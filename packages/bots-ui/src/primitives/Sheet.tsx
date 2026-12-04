// A sheet: a tall panel centred over the app, for a form or a list too long for a dialog and too much for the details
// pane. A header with the title (and whose it is), a body that scrolls, and an optional footer pinned to the bottom for
// the form's actions. Modal like a dialog: Escape and the scrim close it. A phone gets the whole screen.
import { X } from "../icons/index.ts";
import { Dialog as DialogPrimitive } from "radix-ui";
import type { CSSProperties, ReactNode } from "react";
import { cx } from "./cx.ts";
import { IconButton } from "./IconButton.tsx";
import { LayerProvider, useTopLayer } from "./layer.tsx";

export interface SheetProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	title: string;
	/** A quieter line under the title: whose this is ("Routine check"). */
	subtitle?: ReactNode;
	footer?: ReactNode;
	children: ReactNode;
	/** The sheet's width on a wide screen; a phone gets the whole screen. */
	width?: number;
	className?: string;
	/** For screenshot comparisons and tests. */
	dataRef?: string;
}

export function Sheet({
	open,
	onOpenChange,
	title,
	subtitle,
	footer,
	children,
	width = 560,
	className,
	dataRef,
}: SheetProps) {
	const layer = useTopLayer(open);
	return (
		<DialogPrimitive.Root open={open && layer !== undefined} onOpenChange={onOpenChange}>
			<DialogPrimitive.Portal container={layer}>
				<DialogPrimitive.Overlay className="kb-sheet-scrim" />
				<DialogPrimitive.Content
					className={cx("kb-sheet", className)}
					style={{ "--kb-sheet-width": `${width}px` } as CSSProperties}
					data-ref={dataRef}
					aria-describedby={undefined}
					// A toast shows above it: pressing one (Undo, Reload) is not a click outside that closes it.
					onInteractOutside={(event) => {
						if ((event.target as Element | null)?.closest?.(".kb-toast-viewport")) event.preventDefault();
					}}
					onOpenAutoFocus={(event) => {
						// The sheet itself takes focus, not its first field: Tab moves on from there.
						event.preventDefault();
						(event.currentTarget as HTMLElement | null)?.focus();
					}}
				>
					<header className="kb-sheet__header">
						<div className="kb-sheet__heading">
							<DialogPrimitive.Title className="kb-sheet__title">{title}</DialogPrimitive.Title>
							{subtitle && <p className="kb-sheet__subtitle">{subtitle}</p>}
						</div>
						<DialogPrimitive.Close asChild>
							<IconButton
								className="kb-sheet__close"
								label="Close"
								icon={<X size={16} strokeWidth={1.75} />}
								variant="ghost"
								size={32}
								tooltip={false}
							/>
						</DialogPrimitive.Close>
					</header>
					<LayerProvider value={layer}>
						<div className="kb-sheet__body">{children}</div>
						{footer && <footer className="kb-sheet__footer">{footer}</footer>}
					</LayerProvider>
				</DialogPrimitive.Content>
			</DialogPrimitive.Portal>
		</DialogPrimitive.Root>
	);
}
