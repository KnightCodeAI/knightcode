// Brief notices at the bottom of the window, with an optional action such as Undo. They show above everything,
// open dialogs and sheets included: those live in the browser's top layer, so the toasts get a top-layer host of their
// own, raised over them each time a toast appears.
import { Toast as ToastPrimitive } from "radix-ui";
import { createContext, type ReactNode, useCallback, useContext, useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "./Button.tsx";

export interface ToastMessage {
	text: string;
	action?: { label: string; onAction: () => void };
}

const ToastContext = createContext<(message: ToastMessage) => void>(() => undefined);

/** Shows `message` as a toast. Requires a `ToastProvider` above. */
export function useToast(): (message: ToastMessage) => void {
	return useContext(ToastContext);
}

/** Holds the toast queue and the viewport they appear in. */
export function ToastProvider({ children }: { children: ReactNode }) {
	const [toasts, setToasts] = useState<(ToastMessage & { id: number })[]>([]);
	const show = useCallback(
		(message: ToastMessage) => setToasts((list) => [...list, { ...message, id: Date.now() + list.length }]),
		[],
	);
	const dismiss = (id: number) => setToasts((list) => list.filter((t) => t.id !== id));
	const [host, setHost] = useState<HTMLDivElement>();
	useLayoutEffect(() => {
		const element = document.createElement("div");
		element.className = "kb-layer kb-toast-layer";
		element.setAttribute("popover", "manual");
		document.body.append(element);
		setHost(element);
		return () => element.remove();
	}, []);
	// The top layer stacks in the order things were shown: showing the host again puts it over a dialog or sheet that
	// opened after it.
	const count = toasts.length;
	const newest = toasts.at(-1)?.id;
	useLayoutEffect(() => {
		if (!host?.showPopover) return;
		if (host.matches(":popover-open")) host.hidePopover();
		if (count > 0) host.showPopover();
	}, [host, count, newest]);
	return (
		<ToastContext.Provider value={show}>
			<ToastPrimitive.Provider duration={5000}>
				{children}
				{toasts.map((toast) => (
					<ToastPrimitive.Root key={toast.id} className="kb-toast" onOpenChange={(open) => !open && dismiss(toast.id)}>
						<ToastPrimitive.Description>{toast.text}</ToastPrimitive.Description>
						{toast.action && (
							<ToastPrimitive.Action asChild altText={toast.action.label}>
								<Button size="sm" variant="subtle" onClick={toast.action.onAction}>
									{toast.action.label}
								</Button>
							</ToastPrimitive.Action>
						)}
					</ToastPrimitive.Root>
				))}
				{host ? (
					createPortal(<ToastPrimitive.Viewport className="kb-toast-viewport" />, host)
				) : (
					<ToastPrimitive.Viewport className="kb-toast-viewport" />
				)}
			</ToastPrimitive.Provider>
		</ToastContext.Provider>
	);
}
