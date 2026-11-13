// Each bot's Chrome, driven over the DevTools protocol on its loopback debugging port: page snapshots with element
// references (backend node ids), acting on a reference, navigation, and server-side fills whose fields are masked so
// screenshots never show them. Snapshots never include field values.
import { mkdirSync, writeFileSync } from "node:fs";
import { chromeFlags } from "../desktop/chrome-flags.ts";
import { ensureSession, RUNUSER, run, type Session } from "./desktop.ts";

export type BrowserRequest =
	| { action: "snapshot" }
	| { action: "navigate"; url: string }
	| { action: "act"; ref: string; do: "click" | "type" | "select" | "press" | "hover" | "scroll"; text?: string }
	| { action: "fill"; ref: string; secret: string }
	| { action: "location" };

const SNAPSHOT_LINES = 400;
/** How much of the page's visible text a snapshot carries. */
const SNAPSHOT_TEXT = 8_000;

/** Keys a model names, as DevTools key events (Enter must carry its text to submit forms). */
const KEYS: Record<string, { key: string; code: string; keyCode: number; text?: string }> = {
	Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
	Tab: { key: "Tab", code: "Tab", keyCode: 9 },
	Escape: { key: "Escape", code: "Escape", keyCode: 27 },
	Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
	ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
	ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
	ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
	ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
	PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
	PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
};

async function debugTarget(session: Session): Promise<string | undefined> {
	try {
		const targets = (await (await fetch(`http://127.0.0.1:${session.debugPort}/json`)).json()) as {
			type: string;
			webSocketDebuggerUrl?: string;
		}[];
		return targets.find((target) => target.type === "page")?.webSocketDebuggerUrl;
	} catch {
		return undefined;
	}
}

/**
 * The bot's Chrome, started as the bot's user on its own display when it is not running. Its flags are also written to
 * the user's ~/.config/kb-chrome.args, which the desktop's Chrome launcher (kb-chrome) reads, so a Chrome the owner
 * reopens from the panel is the same browser the bot's tools drive.
 */
export async function ensureChrome(user: string): Promise<{ session: Session; target: string }> {
	const session = await ensureSession(user);
	let target = await debugTarget(session);
	if (target) return { session, target };
	const flags = chromeFlags({
		profileDir: `/home/${user}/.config/chromium`,
		debugPort: session.debugPort,
		language: process.env.KB_LANGUAGE,
		proxy: process.env.KB_PROXY || undefined,
	});
	mkdirSync(`/home/${user}/.config`, { recursive: true });
	writeFileSync(`/home/${user}/.config/kb-chrome.args`, `${flags.join("\n")}\n`);
	await run(["chown", `${user}:${user}`, `/home/${user}/.config`, `/home/${user}/.config/kb-chrome.args`]);
	Bun.spawn([RUNUSER, "-u", user, "--", "google-chrome", ...flags, "about:blank"], {
		stdio: ["ignore", "ignore", "ignore"],
		env: {
			HOME: `/home/${user}`,
			USER: user,
			DISPLAY: `:${session.display}`,
			XAUTHORITY: `/home/${user}/.Xauthority`,
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			...(process.env.TZ ? { TZ: process.env.TZ } : {}),
		},
	});
	for (let i = 0; i < 100 && !target; i++) {
		await Bun.sleep(150);
		target = await debugTarget(session);
	}
	if (!target) throw new Error("Chrome did not start");
	return { session, target };
}

/** One DevTools session on a page: send a command, await its result. */
async function devtools<T>(url: string, use: (send: (method: string, params?: object) => Promise<any>) => Promise<T>): Promise<T> {
	const socket = new WebSocket(url);
	await new Promise<void>((resolve, reject) => {
		socket.addEventListener("open", () => resolve(), { once: true });
		socket.addEventListener("error", () => reject(new Error("DevTools connection failed")), { once: true });
	});
	let next = 1;
	const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
	socket.addEventListener("message", (event) => {
		const message = JSON.parse(String(event.data)) as { id?: number; result?: unknown; error?: { message: string } };
		const waiter = message.id === undefined ? undefined : pending.get(message.id);
		if (!waiter) return;
		pending.delete(message.id!);
		if (message.error) waiter.reject(new Error(message.error.message));
		else waiter.resolve(message.result);
	});
	const send = (method: string, params: object = {}) =>
		new Promise<any>((resolve, reject) => {
			const id = next++;
			pending.set(id, { resolve, reject });
			socket.send(JSON.stringify({ id, method, params }));
		});
	try {
		return await use(send);
	} finally {
		socket.close();
	}
}

type AxNode = {
	ignored?: boolean;
	role?: { value?: string };
	name?: { value?: string };
	backendDOMNodeId?: number;
};

const SKIP_ROLES = new Set(["generic", "none", "InlineTextBox", "LineBreak", "RootWebArea", "StaticText"]);

async function pageInfo(send: (method: string, params?: object) => Promise<any>) {
	const evaluated = await send("Runtime.evaluate", { expression: "JSON.stringify([location.href, document.title])", returnByValue: true });
	const [url, title] = JSON.parse(evaluated.result.value as string) as [string, string];
	return { url, title };
}

async function center(send: (method: string, params?: object) => Promise<any>, backendNodeId: number) {
	await send("DOM.scrollIntoViewIfNeeded", { backendNodeId });
	const { model } = await send("DOM.getBoxModel", { backendNodeId });
	const quad = model.content as number[];
	return { x: (quad[0]! + quad[4]!) / 2, y: (quad[1]! + quad[5]!) / 2 };
}

/**
 * A point in the page's viewport as a point on the bot's screen: the window's position plus its frame (the borders
 * either side, the tab strip and toolbar above), so the app can draw the bot's pointer over its screen.
 */
async function onScreen(send: (method: string, params?: object) => Promise<any>, x: number, y: number) {
	const { result } = await send("Runtime.evaluate", {
		expression: "JSON.stringify([screenX, screenY, outerWidth - innerWidth, outerHeight - innerHeight, devicePixelRatio])",
		returnByValue: true,
	});
	const [left, top, frameX, frameY, ratio] = JSON.parse(result.value as string) as number[];
	const side = frameX! / 2;
	return { x: Math.round((left! + side + x) * ratio!), y: Math.round((top! + frameY! - side + y) * ratio!) };
}

export async function browserAction(user: string, request: BrowserRequest) {
	const { target } = await ensureChrome(user);
	return devtools(target, async (send) => {
		await send("DOM.getDocument", { depth: 0 });
		switch (request.action) {
			case "location":
				return pageInfo(send);
			case "navigate": {
				if (request.url === "back") await send("Runtime.evaluate", { expression: "history.back()" });
				else if (!/^https?:\/\//i.test(request.url)) return { error: "Only http and https addresses can be opened." };
				else await send("Page.navigate", { url: request.url });
				for (let i = 0; i < 100; i++) {
					const state = await send("Runtime.evaluate", { expression: "document.readyState", returnByValue: true });
					if (state.result.value === "complete") break;
					await Bun.sleep(150);
				}
				return pageInfo(send);
			}
			case "snapshot": {
				const { nodes } = (await send("Accessibility.getFullAXTree")) as { nodes: AxNode[] };
				const lines: string[] = [];
				for (const node of nodes) {
					const role = node.role?.value ?? "";
					const name = (node.name?.value ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
					if (node.ignored || SKIP_ROLES.has(role) || node.backendDOMNodeId === undefined) continue;
					if (!name && !["textbox", "combobox", "searchbox", "checkbox", "radio", "button", "link"].includes(role)) continue;
					lines.push(`[${node.backendDOMNodeId}] ${role}${name ? ` "${name}"` : ""}`);
					if (lines.length >= SNAPSHOT_LINES) {
						lines.push("…(more elements; scroll or navigate to see others)");
						break;
					}
				}
				// The page's own words first (form values are not part of innerText, so filled secrets never show).
				const { result } = await send("Runtime.evaluate", {
					expression: `(document.body ? document.body.innerText : "").replace(/\\n{3,}/g, "\\n\\n").slice(0, ${SNAPSHOT_TEXT})`,
					returnByValue: true,
				});
				const words = String(result?.value ?? "").trim();
				return { ...(await pageInfo(send)), snapshot: `${words ? `Page text:\n${words}\n\n` : ""}Elements:\n${lines.join("\n")}` };
			}
			case "act":
			case "fill": {
				if (request.action === "act" && request.do === "scroll" && request.ref === "page") {
					const up = /up/i.test(request.text ?? "");
					await send("Runtime.evaluate", { expression: `window.scrollBy(0, ${up ? -1 : 1} * Math.round(innerHeight * 0.8))` });
					await Bun.sleep(200);
					return pageInfo(send);
				}
				const backendNodeId = Number(request.ref);
				if (!Number.isInteger(backendNodeId)) return { error: "Unknown ref; take a new browser_snapshot." };
				if (request.action === "fill") {
					await send("DOM.focus", { backendNodeId });
					const { object } = await send("DOM.resolveNode", { backendNodeId });
					// Masked before the value goes in, so no screenshot can catch it.
					await send("Runtime.callFunctionOn", {
						objectId: object.objectId,
						functionDeclaration:
							"function () { this.setAttribute('data-kb-masked', ''); this.style.webkitTextSecurity = 'disc'; this.value = ''; }",
					});
					await send("Input.insertText", { text: request.secret });
					return pageInfo(send);
				}
				if (request.do === "type" || request.do === "press") {
					await send("DOM.focus", { backendNodeId });
					if (request.do === "type") await send("Input.insertText", { text: request.text ?? "" });
					else {
						const name = request.text ?? "Enter";
						const key = KEYS[name] ?? { key: name, code: name, keyCode: 0, ...(name.length === 1 ? { text: name } : {}) };
						await send("Input.dispatchKeyEvent", { type: "keyDown", key: key.key, code: key.code, windowsVirtualKeyCode: key.keyCode, ...(key.text ? { text: key.text } : {}) });
						await send("Input.dispatchKeyEvent", { type: "keyUp", key: key.key, code: key.code, windowsVirtualKeyCode: key.keyCode });
					}
				} else if (request.do === "scroll") {
					await send("DOM.scrollIntoViewIfNeeded", { backendNodeId });
				} else if (request.do === "select") {
					const { object } = await send("DOM.resolveNode", { backendNodeId });
					await send("Runtime.callFunctionOn", {
						objectId: object.objectId,
						arguments: [{ value: request.text ?? "" }],
						functionDeclaration:
							"function (wanted) { const option = [...this.options].find((o) => o.value === wanted || o.label === wanted); if (option) { this.value = option.value; this.dispatchEvent(new Event('input', { bubbles: true })); this.dispatchEvent(new Event('change', { bubbles: true })); } }",
					});
				} else {
					const { x, y } = await center(send, backendNodeId);
					await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
					if (request.do === "click")
						for (const type of ["mousePressed", "mouseReleased"])
							await send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
					await Bun.sleep(300);
					return { ...(await pageInfo(send)), pointer: await onScreen(send, x, y) };
				}
				await Bun.sleep(300);
				return pageInfo(send);
			}
		}
	});
}

/** Closes every bot's Chrome cleanly before a save, so profiles on disk are consistent. */
export async function quiesceBrowsers(sessions: Session[]): Promise<void> {
	await Promise.all(
		sessions.map(async (session) => {
			const target = await debugTarget(session);
			if (!target) return;
			try {
				const version = (await (await fetch(`http://127.0.0.1:${session.debugPort}/json/version`)).json()) as {
					webSocketDebuggerUrl: string;
				};
				await devtools(version.webSocketDebuggerUrl, (send) => send("Browser.close").catch(() => undefined));
			} catch {
				await run(["pkill", "-TERM", "-u", session.user, "chrome"]);
			}
			for (let i = 0; i < 50 && (await debugTarget(session)); i++) await Bun.sleep(100);
		}),
	);
}
