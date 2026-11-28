// An interactive panel from an MCP server (MCP Apps). It loads from the sandbox origin the server hands out, never from
// the app's own origin, and its tool calls go to the API, which applies the same approval policy as the model's own.
import { useEffect, useRef, useState } from "react";
import { CircleAlert } from "../icons/index.ts";
import { currentTheme } from "../theme.ts";
import { PANEL_MIN_HEIGHT, PanelBridge, parsePanelData } from "./panel-bridge.ts";

export interface McpAppFrameProps {
	title: string;
	tool: string;
	/** The call's arguments and the server's whole result, as JSON text (either may be missing). */
	input?: string;
	result?: string;
	/** A fresh short-lived address for the panel. */
	load: () => Promise<{ url: string }>;
	/** A `tools/call` from the panel, for the owner's approval; rejects with a reason the panel is told. */
	callTool: (name: string, args: Record<string, unknown>) => Promise<void>;
}

/** The panel, or a plain line when it cannot be shown. */
export function McpAppFrame({ title, tool, input, result, load, callTool }: McpAppFrameProps) {
	const frame = useRef<HTMLIFrameElement>(null);
	const [src, setSrc] = useState<string>();
	// "blocked": its address is not on the sandbox origin, so it never can show; "error": loading failed, it may next time.
	const [failed, setFailed] = useState<"blocked" | "error">();
	const [attempt, setAttempt] = useState(0);
	const [height, setHeight] = useState(PANEL_MIN_HEIGHT * 4);
	const live = useRef({ callTool, load });
	live.current = { callTool, load };
	useEffect(() => {
		let gone = false;
		loadWithRetry(() => live.current.load())
			.then(({ url }) => {
				if (gone) return;
				if (!isAllowed(url)) setFailed("blocked");
				else setSrc(url);
			})
			.catch(() => !gone && setFailed("error"));
		return () => {
			gone = true;
		};
	}, [attempt]);
	useEffect(() => {
		if (!src) return;
		const origin = new URL(src).origin;
		const bridge = new PanelBridge({
			post: (message) => frame.current?.contentWindow?.postMessage(message, origin),
			theme: currentTheme,
			input: parsePanelData(input),
			result: parsePanelData(result),
			fallbackText: "The result was too large to show here; the bot has it.",
			tool,
			onSize: setHeight,
			callTool: (name, args) => live.current.callTool(name, args),
			openLink: (url) => void window.open(url, "_blank", "noopener,noreferrer"),
		});
		const listener = (event: MessageEvent) => {
			// Only this panel's window, from the sandbox origin, is listened to.
			if (event.source !== frame.current?.contentWindow || event.origin !== origin) return;
			void bridge.receive(event.data);
		};
		window.addEventListener("message", listener);
		return () => window.removeEventListener("message", listener);
	}, [src, input, result, tool]);
	if (failed === "blocked")
		return (
			<div className="kb-panel-blocked kb-panel-blocked--notice" role="note">
				<CircleAlert size={14} aria-hidden />
				<span>
					<strong>Panel unavailable.</strong> It cannot open in this app. Ask the bot to describe the result instead.
				</span>
			</div>
		);
	if (failed === "error")
		return (
			<div className="kb-panel-blocked kb-panel-blocked--retry" role="alert">
				<span>The panel did not load.</span>
				<button
					type="button"
					className="kb-panel-retry"
					onClick={() => {
						setFailed(undefined);
						setAttempt((n) => n + 1);
					}}
				>
					Try again
				</button>
			</div>
		);
	if (!src)
		return (
			<div className="kb-app-frame kb-app-frame--loading" style={{ height }} aria-busy="true">
				<span className="kb-shimmer" role="status">
					Loading panel…
				</span>
			</div>
		);
	return (
		<iframe
			ref={frame}
			className="kb-app-frame"
			style={{ height }}
			src={src}
			title={title}
			sandbox={PANEL_SANDBOX}
			referrerPolicy="no-referrer"
			allow=""
		/>
	);
}

/** A short-lived address can fail while the server restarts or the network drops; try again before giving up. */
export async function loadWithRetry<T>(
	load: () => Promise<T>,
	delaysMs: readonly number[] = [1_000, 3_000, 9_000],
): Promise<T> {
	for (const delay of delaysMs) {
		try {
			return await load();
		} catch {
			await new Promise((resolve) => setTimeout(resolve, delay));
		}
	}
	return load();
}

/**
 * The panel frame's sandbox. allow-same-origin keeps the panel on its own origin (otherwise it is "null" and the
 * origin check above could never pass); that is safe only because `isAllowed` refuses the app's own origin.
 */
export const PANEL_SANDBOX = "allow-scripts allow-forms allow-same-origin";

/** True for an https address on another origin than the app's own. */
export function isAllowed(url: string): boolean {
	try {
		const parsed = new URL(url);
		return parsed.protocol === "https:" && parsed.origin !== globalThis.location?.origin;
	} catch {
		return false;
	}
}
