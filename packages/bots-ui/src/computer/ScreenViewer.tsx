// A bot's screen behind a short-lived capability. Keep startup visible until its page says the screen is up
// (`computer-screen-ready`, once noVNC connects: the document loads seconds earlier), and put retry controls outside
// the iframe so view-only screens never need pointer or keyboard input.
import { type ReactNode, useEffect, useRef, useState } from "react";

/** Why the screen could not be shown: the screen page's reason when it gave one. */
export interface ScreenFailure {
	message: string;
	reason?: string;
}

/** What an `overlay` draws from: the screen is loading (no capability yet, or not connected yet), or it failed. */
export interface ScreenState {
	loading: boolean;
	failure?: ScreenFailure;
	retry: () => void;
}

export interface ScreenViewerProps {
	/** The capability URL from the API; view and control are separate capabilities. */
	capabilityUrl?: string;
	mode: "view" | "control";
	/** Shown in the frame while there is no screen or its document is loading. */
	status?: ReactNode;
	/** A capability request failure; iframe failures arrive from the verified screen window. */
	error?: string;
	/** Requests a fresh capability after a failed connection. */
	onRetry?: () => void;
	/** Replaces the built-in status and error block (the Computer tab draws the reference's states itself). */
	overlay?: (state: ScreenState) => ReactNode;
	/** Hears when loading starts or ends and when the screen fails. */
	onState?: (state: Omit<ScreenState, "retry">) => void;
	/** Controls laid over the frame. */
	children?: ReactNode;
	title?: string;
	className?: string;
}

/** The screen in its frame. Control mode lets keyboard and pointer reach the computer; view mode does not. */
export function ScreenViewer({
	capabilityUrl,
	mode,
	status,
	error,
	onRetry,
	overlay,
	onState,
	children,
	title = "Screen",
	className,
}: ScreenViewerProps) {
	const frame = useRef<HTMLIFrameElement>(null);
	const [readyUrl, setReadyUrl] = useState<string>();
	const [failed, setFailed] = useState<ScreenFailure & { url: string }>();
	const failure: ScreenFailure | undefined = error
		? { message: error }
		: failed?.url === capabilityUrl && failed
			? { message: failed.message, ...(failed.reason ? { reason: failed.reason } : {}) }
			: undefined;
	const loading = !failure && (!capabilityUrl || readyUrl !== capabilityUrl);
	const report = useRef(onState);
	report.current = onState;
	useEffect(
		() => report.current?.({ loading, ...(failure ? { failure } : {}) }),
		// The failure is rebuilt on every render: what it says is what changes.
		[loading, failure?.message, failure?.reason],
	);
	useEffect(() => {
		if (!capabilityUrl) return;
		const origin = new URL(capabilityUrl, location.href).origin;
		const receive = (event: MessageEvent<unknown>) => {
			// The iframe is a wire boundary: no other window or origin can replace the preview with an error.
			if (event.origin !== origin || event.source !== frame.current?.contentWindow) return;
			const data = event.data;
			if (!data || typeof data !== "object" || !("kind" in data)) return;
			if (data.kind === "computer-screen-ready") return setReadyUrl(capabilityUrl);
			if (data.kind !== "computer-screen-error" || !("message" in data) || typeof data.message !== "string") return;
			const reason = "reason" in data && typeof data.reason === "string" ? data.reason : undefined;
			setFailed({ url: capabilityUrl, message: data.message, ...(reason ? { reason } : {}) });
		};
		window.addEventListener("message", receive);
		return () => window.removeEventListener("message", receive);
	}, [capabilityUrl]);
	// Control turns the connected screen's input on and off in place (the page flips noVNC's view-only flag; the
	// Worker drops input unless the user holds control), so it never reconnects.
	useEffect(() => {
		if (!capabilityUrl || readyUrl !== capabilityUrl) return;
		const origin = new URL(capabilityUrl, location.href).origin;
		frame.current?.contentWindow?.postMessage({ kind: "computer-screen-input", on: mode === "control" }, origin);
	}, [capabilityUrl, readyUrl, mode]);
	const retry = () => {
		setFailed(undefined);
		setReadyUrl(undefined);
		if (onRetry) onRetry();
		else if (frame.current && capabilityUrl) frame.current.src = capabilityUrl;
	};
	return (
		<div className={className ?? "kb-screen"} data-mode={mode} data-ref="screen-viewer" aria-busy={loading}>
			{capabilityUrl && (
				<iframe
					key={capabilityUrl}
					ref={frame}
					className="kb-screen__frame"
					src={capabilityUrl}
					title={title}
					// Its capability, not the app session cookie, authorizes this document and its WebSocket.
					sandbox="allow-scripts allow-same-origin allow-pointer-lock"
					allow="clipboard-write"
					referrerPolicy="no-referrer"
					tabIndex={mode === "control" ? 0 : -1}
					style={{
						pointerEvents: mode === "control" ? "auto" : "none",
						visibility: loading || failure ? "hidden" : "visible",
					}}
				/>
			)}
			{overlay
				? overlay({ loading, retry, ...(failure ? { failure } : {}) })
				: (loading || failure) && (
						<div className="kb-screen__status">
							{failure ? (
								<>
									<span className="kb-screen__label" role="alert">
										{failure.message}
									</span>
									<button type="button" className="kb-button" onClick={retry}>
										Try again
									</button>
								</>
							) : (
								status
							)}
						</div>
					)}
			{children}
		</div>
	);
}
