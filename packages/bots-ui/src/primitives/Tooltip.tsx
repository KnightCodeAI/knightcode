// A small label that appears on hover or focus.
import { Tooltip as TooltipPrimitive } from "radix-ui";
import type { ReactElement, ReactNode } from "react";
import { cx } from "./cx.ts";
import { useLayer } from "./layer.tsx";

export interface TooltipProps {
	content: ReactNode;
	children: ReactElement;
	side?: "top" | "right" | "bottom" | "left";
	className?: string;
}

/** Wraps one focusable child. A provider higher up is optional; each tooltip carries its own. */
export function Tooltip({ content, children, side = "bottom", className }: TooltipProps) {
	const layer = useLayer();
	return (
		<TooltipPrimitive.Provider delayDuration={400} skipDelayDuration={200}>
			<TooltipPrimitive.Root>
				<TooltipPrimitive.Trigger asChild>{children}</TooltipPrimitive.Trigger>
				<TooltipPrimitive.Portal container={layer}>
					<TooltipPrimitive.Content
						className={cx("kb-tooltip", className)}
						side={side}
						sideOffset={8}
						collisionPadding={8}
						data-ref="tooltip"
					>
						{content}
					</TooltipPrimitive.Content>
				</TooltipPrimitive.Portal>
			</TooltipPrimitive.Root>
		</TooltipPrimitive.Provider>
	);
}
