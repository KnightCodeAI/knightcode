// The capability URL's noVNC viewer and readable startup failures. Modules stay behind the same capability.
// Copied from the Worker's computer/screen-page.ts unchanged.
import type { ScreenMode } from "./screens.ts";

/**
 * What a phone's keyboard did to the text field it types into, as keys for the computer: how many characters it
 * deleted from the end of `before` (a correction deletes the word it replaces), then the X11 key of each character it
 * typed. The screen page runs this from its source, so it stays self-contained: no helpers, no functions inside.
 */
export function keyChanges(before: string, after: string): { backspaces: number; keysyms: number[] } {
	let same = 0;
	while (same < before.length && same < after.length && before[same] === after[same]) same++;
	const keysyms: number[] = [];
	for (const character of after.slice(same)) {
		const point = character.codePointAt(0) ?? 0;
		// A new line is Return; Latin-1 is its own key number; any other character goes by its Unicode code point.
		keysyms.push(point === 10 || point === 13 ? 0xff0d : point < 0x100 ? point : 0x01000000 | point);
	}
	return { backspaces: before.length - same, keysyms };
}

/** A browser document that connects only to its own signed screen WebSocket. */
export function screenPage(url: URL, mode: ScreenMode): Response {
	const nonce = crypto.randomUUID();
	// noVNC bundled into one module when the image is built (computer/Dockerfile).
	const module = JSON.stringify(`${url.pathname}/assets/core/rfb-bundle.js`);
	return document(
		`<div id="desktop"></div><div id="status" role="status"><span id="message">Connecting to the computer…</span><button id="retry" hidden>Try again</button></div><button id="keyboard" type="button" aria-label="Keyboard" aria-pressed="false" hidden><svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"><rect x="2.5" y="5" width="19" height="14" rx="2.5"/><path d="M6.5 9h.01M10 9h.01M14 9h.01M17.5 9h.01M6.5 12.5h.01M10 12.5h.01M14 12.5h.01M17.5 12.5h.01M8 16h8"/></svg></button><textarea id="keys" aria-label="Type on the computer" autocapitalize="off" autocomplete="off" autocorrect="off" spellcheck="false" tabindex="-1"></textarea>`,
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
	// A phone shows its keyboard only for a focused text field, and tells the page what the field holds, not which
	// keys were pressed. So the Keyboard button focuses an unseen field, kept full of filler for Backspace to delete,
	// and each change to it is sent to the computer as key presses.
	const keyChanges = ${keyChanges.toString()};
	const keyboard = document.getElementById("keyboard");
	const keys = document.getElementById("keys");
	const filler = "_".repeat(64);
	let held = filler;
	const refill = () => { keys.value = held = filler; };
	keys.addEventListener("input", (event) => {
		const { backspaces, keysyms } = keyChanges(held, keys.value);
		for (let i = 0; i < backspaces; i++) rfb.sendKey(0xff08, "Backspace");
		for (const keysym of keysyms) rfb.sendKey(keysym);
		held = keys.value;
		// Mid-word the phone may still correct what it typed, so the field is refilled only between words.
		if (!event.isComposing && (held.length < 8 || held.length > 512)) refill();
	});
	// Pressing the button must not move focus to it, or a press with the keyboard up would find it already closed.
	keyboard.addEventListener("mousedown", (event) => event.preventDefault());
	const toggleKeyboard = (event) => {
		// Also on touchend, where a phone still allows the keyboard to be raised; the tap's click then never follows.
		event.preventDefault();
		if (document.activeElement === keys) return keys.blur();
		refill();
		keys.focus({ preventScroll: true });
	};
	keyboard.addEventListener("touchend", toggleKeyboard);
	keyboard.addEventListener("click", toggleKeyboard);
	// While the keyboard is up, pressing the screen (to pick where to type) must not take focus and close it.
	keys.addEventListener("focus", () => { keyboard.setAttribute("aria-pressed", "true"); rfb.focusOnClick = false; });
	keys.addEventListener("blur", () => { keyboard.setAttribute("aria-pressed", "false"); rfb.focusOnClick = true; });
	// Taking or handing back control turns input on or off in place, never reconnecting; the Worker passes a view
	// screen's input only while the user holds control, whatever this page sends. The Keyboard button is for devices
	// whose pointer is a finger, while they hold control.
	const setInput = (on) => {
		rfb.viewOnly = !on;
		keyboard.hidden = !on || !matchMedia("(pointer: coarse)").matches;
		if (!on) keys.blur();
	};
	setInput(${mode !== "view"});
	window.addEventListener("message", (event) => {
		if (event.source === parent && event.data?.kind === "computer-screen-input") setInput(event.data.on === true);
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
#keyboard{position:absolute;right:8px;bottom:8px;display:grid;place-items:center;width:44px;height:44px;padding:0;border-color:rgba(255,255,255,.18);border-radius:12px;background:rgba(20,20,20,.72);color:#eee;touch-action:manipulation}
#keyboard[hidden]{display:none}#keyboard[aria-pressed=true]{background:#eee;color:#141414}
#keys{position:fixed;top:0;left:0;width:1px;height:1px;padding:0;border:0;outline:0;opacity:0;resize:none;font-size:16px}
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
