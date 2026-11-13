// The capability URL's noVNC viewer and readable startup failures. Modules stay behind the same capability.
import type { ScreenMode } from "./screens.ts";

/** A browser document that connects only to its own signed screen WebSocket. */
export function screenPage(url: URL, mode: ScreenMode): Response {
	const nonce = crypto.randomUUID();
	// noVNC bundled into one module when the image is built (computer/Dockerfile).
	const module = JSON.stringify(`${url.pathname}/assets/core/rfb-bundle.js`);
	return document(
		`<div id="desktop"></div><div id="status" role="status"><span id="message">Connecting to the computer…</span><button id="retry" hidden>Try again</button></div>`,
		`<script type="module" nonce="${nonce}">
const status = document.getElementById("status");
const message = document.getElementById("message");
const retry = document.getElementById("retry");
retry.addEventListener("click", () => location.reload());
const failed = (text, reason = "disconnected") => {
	message.textContent = text;
	retry.hidden = false;
	status.hidden = false;
	parent.postMessage({ kind: "computer-screen-error", message: text, reason }, "*");
};
try {
	const { default: RFB } = await import(${module});
	const socket = new URL(location.href);
	socket.protocol = socket.protocol === "https:" ? "wss:" : "ws:";
	socket.search = "";
	socket.hash = "";
	// A connection that never answers (the computer was still waking, say) is retried, then reported.
	let rfb;
	let channel;
	for (let attempt = 1; ; attempt++) {
		// The page opens the socket and hands it to noVNC, so it can also say on it whether it is in view.
		channel = new WebSocket(socket.href);
		rfb = new RFB(document.getElementById("desktop"), channel, { shared: true });
		rfb.viewOnly = ${mode === "view"};
		rfb.scaleViewport = true;
		rfb.resizeSession = false;
		rfb.background = "transparent";
		const outcome = await new Promise((resolve) => {
			const timer = setTimeout(() => resolve("timeout"), 20000);
			rfb.addEventListener("connect", () => { clearTimeout(timer); resolve("connected"); });
			rfb.addEventListener("disconnect", () => { clearTimeout(timer); resolve("disconnected"); });
			rfb.addEventListener("securityfailure", () => { clearTimeout(timer); resolve("expired"); });
		});
		if (outcome === "connected") break;
		if (outcome === "expired" || attempt === 3) throw new Error(outcome);
		if (outcome === "timeout") rfb.disconnect();
	}
	status.hidden = true;
	// The app keeps its own starting stage up until now: the document loads seconds before noVNC connects.
	parent.postMessage({ kind: "computer-screen-ready" }, "*");
	// Taking or handing back control turns input on or off in place, never reconnecting; the Worker passes a view
	// screen's input only while the user holds control, whatever this page sends.
	window.addEventListener("message", (event) => {
		if (event.source === parent && event.data?.kind === "computer-screen-input") rfb.viewOnly = event.data.on !== true;
	});
	// The computer stays awake for a screen only while it can be seen: text frames say so (noVNC's own are binary).
	const report = () => {
		if (channel.readyState === WebSocket.OPEN) channel.send(document.visibilityState === "hidden" ? "hidden" : "visible");
	};
	document.addEventListener("visibilitychange", report);
	report();
	rfb.addEventListener("disconnect", () => failed("Screen disconnected. Try again to reconnect."));
	window.addEventListener("pagehide", () => rfb.disconnect(), { once: true });
} catch (error) {
	failed(
		error.message === "expired"
			? "Screen access expired. Reopen the Computer tab."
			: error.message === "timeout" || error.message === "disconnected"
				? "The screen did not connect. Try again to reconnect."
				: "Could not load the screen. Try again to reconnect.",
		error.message === "expired" ? "expired" : "disconnected",
	);
}
</script>`,
		nonce,
		200,
	);
}

/** A failed start remains legible inside the iframe, without exposing provider errors or credentials. */
export function screenFailure(reason: "spending_limit" | "maintenance" | "unavailable" | "expired"): Response {
	const messages = {
		spending_limit: "No computer time is available. Check your balance and spending limit in Settings → Billing.",
		maintenance: "The computer is under maintenance. Try again when it finishes.",
		unavailable: "The computer could not start. Try again.",
		expired: "Screen access expired. Reopen the Computer tab.",
	};
	const nonce = crypto.randomUUID();
	return document(
		`<div id="status"><span role="alert">${messages[reason]}</span>${reason === "expired" ? "" : '<button id="retry">Try again</button>'}</div>`,
		`<script nonce="${nonce}">parent.postMessage(${JSON.stringify({ kind: "computer-screen-error", message: messages[reason], reason })}, "*");document.getElementById("retry")?.addEventListener("click", () => location.reload());</script>`,
		nonce,
		// 503 for a failed start: proxies in front (Cloudflare's tunnel) swap a 502's page for their own.
		reason === "expired" ? 403 : reason === "unavailable" ? 503 : 409,
	);
}

function document(body: string, script: string, nonce: string, status: number): Response {
	return new Response(
		`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>Computer screen</title><style>
html,body,#desktop{width:100%;height:100%;margin:0;overflow:hidden;background:transparent}
body{font:13px/1.5 system-ui,sans-serif;color:#a3a3a3}
#status{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;padding:24px;text-align:center}
#status[hidden],button[hidden]{display:none}
button{font:inherit;color:inherit;background:transparent;border:1px solid #555;border-radius:6px;padding:6px 12px;cursor:pointer}
button:hover{color:#eee;border-color:#888}button:focus-visible{outline:2px solid #aaa;outline-offset:3px}button:active{transform:scale(.97)}
</style></head><body>${body}${script}</body></html>`,
		{
			status,
			headers: {
				"content-type": "text/html; charset=utf-8",
				"cache-control": "no-store",
				"referrer-policy": "no-referrer",
				"x-content-type-options": "nosniff",
				"content-security-policy": `default-src 'none'; script-src 'self' 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; img-src data: blob:; base-uri 'none'; form-action 'none'`,
			},
		},
	);
}
