// What one browser request does on a page, over an open DevTools session: snapshots with element references
// (backend node ids), acting on a reference, navigation, and fills whose fields are masked so screenshots never
// show them. Snapshots never include field values. Nothing here needs Bun, so the Worker tests can drive it.

export type BrowserRequest =
	| { action: "snapshot" }
	| { action: "navigate"; url: string }
	| { action: "act"; ref: string; do: "click" | "type" | "select" | "press" | "hover" | "scroll"; text?: string }
	| { action: "fill"; ref: string; secret: string }
	| { action: "location" }
	/** Answers the dialog the page shows: accept (OK, with `text` for a prompt) or dismiss (Cancel). */
	| { action: "dialog"; accept: boolean; text?: string };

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

export type Send = (method: string, params?: object) => Promise<any>;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export const STALE_REF = "That ref is from an older version of the page, so nothing was done. Use a ref from the page below.";

/** Each bot's document (its main frame's load) at its last snapshot: a ref from an earlier document is refused. */
const snapshotDocuments = new Map<string, string>();

const documentId = async (send: Send): Promise<string> => (await send("Page.getFrameTree")).frameTree.frame.loaderId;

/**
 * Whether `backendNodeId` no longer names the element the bot saw: the page was left or reloaded since its last
 * snapshot (a new page may reuse the number for another element), or the element was removed or replaced.
 */
async function staleRef(send: Send, user: string, backendNodeId: number): Promise<boolean> {
	const seen = snapshotDocuments.get(user);
	if (seen !== undefined && seen !== (await documentId(send))) return true;
	try {
		const { object } = await send("DOM.resolveNode", { backendNodeId });
		const { result } = await send("Runtime.callFunctionOn", {
			objectId: object.objectId,
			functionDeclaration: "function () { return this.isConnected; }",
			returnByValue: true,
		});
		return result.value !== true;
	} catch {
		return true;
	}
}

async function snapshot(send: Send, user: string) {
	// Read before the elements: a page that navigates meanwhile makes these refs stale, never the next page's valid.
	const document = await documentId(send);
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
	snapshotDocuments.set(user, document);
	return { ...(await pageInfo(send)), snapshot: `${words ? `Page text:\n${words}\n\n` : ""}Elements:\n${lines.join("\n")}` };
}

/** One browser request on an open DevTools session (apart from browserAction so a test can drive it). */
export async function pageAction(send: Send, user: string, request: BrowserRequest) {
	await send("DOM.getDocument", { depth: 0 });
	switch (request.action) {
		case "location":
			return pageInfo(send);
		case "dialog":
			return { error: "No dialog is open on the page." };
		case "navigate": {
			if (request.url === "back") await send("Runtime.evaluate", { expression: "history.back()" });
			else if (!/^https?:\/\//i.test(request.url)) return { error: "Only http and https addresses can be opened." };
			else await send("Page.navigate", { url: request.url });
			for (let i = 0; i < 100; i++) {
				const state = await send("Runtime.evaluate", { expression: "document.readyState", returnByValue: true });
				if (state.result.value === "complete") break;
				await sleep(150);
			}
			return pageInfo(send);
		}
		case "snapshot":
			return snapshot(send, user);
		case "act":
		case "fill": {
			if (request.action === "act" && request.do === "scroll" && request.ref === "page") {
				const up = /up/i.test(request.text ?? "");
				await send("Runtime.evaluate", { expression: `window.scrollBy(0, ${up ? -1 : 1} * Math.round(innerHeight * 0.8))` });
				await sleep(200);
				return pageInfo(send);
			}
			const backendNodeId = Number(request.ref);
			if (!Number.isInteger(backendNodeId)) return { error: "Unknown ref; take a new browser_snapshot." };
			if (await staleRef(send, user, backendNodeId)) return { ...(await snapshot(send, user)), error: STALE_REF };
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
				await sleep(300);
				return { ...(await pageInfo(send)), pointer: await onScreen(send, x, y) };
			}
			await sleep(300);
			return pageInfo(send);
		}
	}
}

/** A JavaScript dialog the page shows (alert, confirm, prompt, or a "leave this page?" check). */
export type PageDialog = { type: string; message: string };

/** Subscribes to a DevTools event on the open session; the returned function unsubscribes. */
export type On = (method: string, handler: (params: any) => void) => () => void;

/** What the bot is told while a dialog blocks the page. */
export function dialogError(dialog: PageDialog): string {
	const words = dialog.message.replace(/\s+/g, " ").trim().slice(0, 500);
	const kind = dialog.type === "beforeunload" ? "a leave-this-page" : `a ${dialog.type}`;
	return `The page is showing ${kind} dialog${words ? `: "${words}"` : ""}. Nothing on the page works until it is answered: use browser_act with do "accept" (OK) or "dismiss" (Cancel)${dialog.type === "prompt" ? ", and text for the answer it asks for" : ""}.`;
}

/** Each bot's open dialog, kept by its lasting DevTools session (watchDialogs) and by the requests that see it. */
const openDialogs = new Map<string, PageDialog>();

/** How long a page may take to answer before a dialog nobody saw open is taken to block it. */
const RESPONSIVE_MS = 2_000;

/** What the bot is told when the page does not answer and no dialog is known: one may be open. */
export const NOT_ANSWERING =
	'The page is not answering, most likely because a dialog is open. Answer it with browser_act, do "accept" (OK) or "dismiss" (Cancel); or take a computer_screenshot to see it.';

/**
 * Keeps a bot's open dialog known between requests, on the bot's lasting DevTools session (one with page events on
 * from before any dialog: Chrome tells a session opened later nothing, and answers nothing on it).
 */
export function watchDialogs(on: On, user: string): void {
	on("Page.javascriptDialogOpening", (params: { type?: string; message?: string }) =>
		openDialogs.set(user, { type: String(params.type ?? "alert"), message: String(params.message ?? "") }),
	);
	on("Page.javascriptDialogClosed", () => openDialogs.delete(user));
}

/**
 * One browser request with the page's dialogs in view. A dialog stops the page's scripts, so every later step would
 * wait on it: a request made while one is open, or one that opens it, returns at once with what it says, and the bot
 * answers it with a dialog request. A page that does not answer is reported rather than waited on. A leave-this-page
 * check raised by the bot's own navigation is accepted.
 */
export async function pageRequest(send: Send, on: On, user: string, request: BrowserRequest) {
	let opened: (dialog: PageDialog) => void = () => {};
	const opening = new Promise<PageDialog>((resolve) => (opened = resolve));
	const leaving = request.action === "navigate";
	const offs = [
		on("Page.javascriptDialogOpening", (params: { type?: string; message?: string }) => {
			const dialog = { type: String(params.type ?? "alert"), message: String(params.message ?? "") };
			if (leaving && dialog.type === "beforeunload") {
				openDialogs.delete(user);
				void send("Page.handleJavaScriptDialog", { accept: true }).catch(() => undefined);
				return;
			}
			openDialogs.set(user, dialog);
			opened(dialog);
		}),
		on("Page.javascriptDialogClosed", () => openDialogs.delete(user)),
	];
	try {
		if (request.action === "dialog") {
			// Answered whether or not one was seen opening (a timer may have raised it before this session watched).
			try {
				await send("Page.handleJavaScriptDialog", {
					accept: request.accept,
					...(request.text === undefined ? {} : { promptText: request.text }),
				});
			} catch {
				openDialogs.delete(user);
				return { ...(await pageInfo(send)), error: "No dialog is open on the page." };
			}
			openDialogs.delete(user);
			await sleep(300);
			return pageInfo(send);
		}
		const known = openDialogs.get(user);
		if (known) return { dialog: known, error: dialogError(known) };
		// A page whose scripts are stopped answers nothing; waiting on it would hold the bot's turn.
		const answers = await Promise.race([
			send("Runtime.evaluate", { expression: "1", returnByValue: true }).then(() => true),
			sleep(RESPONSIVE_MS).then(() => false),
		]);
		if (!answers) return { error: NOT_ANSWERING };
		const done = pageAction(send, user, request);
		const outcome = await Promise.race([done.then((result) => ({ result })), opening.then((dialog) => ({ dialog }))]);
		if ("dialog" in outcome) {
			done.catch(() => undefined);
			return { dialog: outcome.dialog, error: dialogError(outcome.dialog) };
		}
		return outcome.result;
	} finally {
		for (const off of offs) off();
	}
}
