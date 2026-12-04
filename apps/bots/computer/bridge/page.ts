// What one browser request does on a page, over an open DevTools session: snapshots with element references
// (backend node ids), acting on a reference, navigation, and fills whose fields are masked so screenshots never
// show them. Snapshots never include field values. Nothing here needs Bun, so the Worker tests can drive it.
// Beyond the first page: reading more of a long page or one part of it, the frames inside a page, a step's result as
// what changed on the page, waiting for text or an address, a picture of the page or one element, JavaScript in the
// page (never on a page holding a filled login), file uploads, downloads, a security check named as one, and a site's
// own sign-in prompt (HTTP sign-in) filled from the vault. Tabs and recovering a stuck page are in browser.ts.
import { readdirSync, statSync } from "node:fs";

/** What one step does to a ref. */
export type ActKind =
	| "click"
	| "double_click"
	| "right_click"
	| "type"
	| "select"
	| "press"
	| "hover"
	| "scroll"
	| "check"
	| "uncheck"
	| "drag";

export type BrowserRequest =
	| { action: "snapshot"; offset?: number; selector?: string }
	| { action: "navigate"; url: string; newTab?: boolean }
	| { action: "act"; ref: string; do: ActKind; text?: string; to?: string }
	| { action: "fill"; ref: string; secret: string }
	| { action: "location" }
	/** Answers the dialog the page shows: accept (OK, with `text` for a prompt) or dismiss (Cancel). */
	| { action: "dialog"; accept: boolean; text?: string }
	| { action: "tabs" }
	| { action: "tab"; id: string; close?: boolean }
	| { action: "wait"; text?: string; url?: string; ms?: number }
	| { action: "evaluate"; script: string }
	| { action: "screenshot"; ref?: string }
	| { action: "upload"; ref: string; paths: string[] }
	| { action: "downloads" }
	/** A video of the tab: browser.ts and record.ts, not the page's session. */
	| { action: "record"; stop?: boolean }
	/** The element at a point on the bot's screen, in the screen's pixels (browser.ts turns the owner's spot into them). */
	| { action: "point"; x: number; y: number };

const SNAPSHOT_LINES = 400;
/** How much of the page's visible text a snapshot carries. */
const SNAPSHOT_TEXT = 8_000;
/** How much of each frame's text a snapshot carries. */
const FRAME_TEXT = 1_500;
/** How much of a step's changes a result carries. */
const CHANGES_TEXT = 3_000;
/** The longest value an evaluated expression returns. */
const VALUE_TEXT = 16_000;
const WAIT_MAX_MS = 30_000;

/** Keys a model names, as DevTools key events (Enter must carry its text to submit forms). */
const KEYS: Record<string, { key: string; code: string; keyCode: number; text?: string }> = {
	Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
	Tab: { key: "Tab", code: "Tab", keyCode: 9 },
	Escape: { key: "Escape", code: "Escape", keyCode: 27 },
	Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
	Delete: { key: "Delete", code: "Delete", keyCode: 46 },
	ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
	ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
	ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
	ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
	PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
	PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
	Home: { key: "Home", code: "Home", keyCode: 36 },
	End: { key: "End", code: "End", keyCode: 35 },
	Space: { key: " ", code: "Space", keyCode: 32, text: " " },
};

type AxNode = {
	ignored?: boolean;
	role?: { value?: string };
	name?: { value?: string };
	backendDOMNodeId?: number;
};

type FrameTree = { frame: { id: string; url: string; loaderId: string }; childFrames?: FrameTree[] };

const SKIP_ROLES = new Set(["generic", "none", "InlineTextBox", "LineBreak", "RootWebArea", "StaticText"]);

/** Card forms of payment providers: never read or acted in; cards go in through fill_card. */
const PAYMENT_HOSTS = /(^|\.)(stripe\.com|stripe\.network|braintreegateway\.com|braintree-api\.com|adyen\.com|paypal\.com|checkout\.com|squareup\.com|klarna\.com)$/i;

/** Hosts of security checks a person must pass (CAPTCHAs and "checking your browser" pages). */
const CHALLENGE_FRAMES = /(^|\.)(challenges\.cloudflare\.com|hcaptcha\.com|recaptcha\.net)$|(^|\.)google\.com\/recaptcha/i;
const CHALLENGE_WORDS =
	/verify (?:that )?you(?:'| a)?re (?:a )?human|confirm (?:that )?you(?:'| a)?re (?:a )?human|i(?:'|’)m not a robot|prove (?:that )?you(?:'| a)?re (?:a )?human|complete (?:the|this) (?:captcha|security check)|checking (?:if the site connection is secure|your browser)|select all (?:images|squares) with|press (?:&|and) hold/i;

/** Boxes for a one-time code a site sends or an authenticator app gives. */
const CODE_FIELDS =
	'input[autocomplete="one-time-code"],input[name*="otp" i],input[id*="otp" i],input[name*="totp" i],input[name*="2fa" i]';

/** What the bot is told when a page shows a security check (undefined when it shows none). */
export function challengeOf(title: string, text: string, frames: readonly string[]): string | undefined {
	if (/^just a moment\.{0,3}$|attention required! \| cloudflare/i.test(title.trim()))
		return "The site shows a Cloudflare check before the page.";
	if (frames.some((url) => CHALLENGE_FRAMES.test(hostAndPath(url)))) return "The page holds a CAPTCHA.";
	if (CHALLENGE_WORDS.test(text.slice(0, 4_000))) return "The page asks to prove a person is there.";
	return undefined;
}

const hostAndPath = (url: string) => {
	try {
		const parsed = new URL(url);
		return `${parsed.hostname}${parsed.pathname}`;
	} catch {
		return "";
	}
};

const hostOf = (url: string) => {
	try {
		return new URL(url).hostname;
	} catch {
		return "";
	}
};

async function pageInfo(send: Send) {
	const evaluated = await send("Runtime.evaluate", { expression: "JSON.stringify([location.href, document.title])", returnByValue: true });
	const [url, title] = JSON.parse(evaluated.result.value as string) as [string, string];
	return { url, title };
}

async function center(send: Send, backendNodeId: number) {
	await send("DOM.scrollIntoViewIfNeeded", { backendNodeId });
	const { model } = await send("DOM.getBoxModel", { backendNodeId });
	const quad = model.content as number[];
	return { x: (quad[0]! + quad[4]!) / 2, y: (quad[1]! + quad[5]!) / 2 };
}

/**
 * A point in the page's viewport as a point on the bot's screen: the window's position plus its frame (the borders
 * either side, the tab strip and toolbar above), so the app can draw the bot's pointer over its screen.
 */
async function onScreen(send: Send, x: number, y: number) {
	const { result } = await send("Runtime.evaluate", {
		expression: "JSON.stringify([screenX, screenY, outerWidth - innerWidth, outerHeight - innerHeight, devicePixelRatio])",
		returnByValue: true,
	});
	const [left, top, frameX, frameY, ratio] = JSON.parse(result.value as string) as number[];
	const side = frameX! / 2;
	return { x: Math.round((left! + side + x) * ratio!), y: Math.round((top! + frameY! - side + y) * ratio!) };
}

/** Climbs from what is under the pointer to the element a person means: a control, a link, a label, a heading. */
const MEANT_ELEMENT = `function () {
	let node = this.nodeType === 1 ? this : this.parentElement;
	const meant = "a,button,input,select,textarea,summary,label,[role],[onclick],img,h1,h2,h3,h4,h5,h6,li,td,th";
	for (let at = node, depth = 0; at && depth < 6; at = at.parentElement, depth++) if (at.matches(meant)) return at;
	return node;
}`;

/** A CSS selector for the element (its id when unique, else a short path of tags and places), and its words. */
const ELEMENT_DETAILS = `function () {
	const unique = (selector) => { try { return document.querySelectorAll(selector).length === 1; } catch { return false; } };
	let selector = "";
	if (this.id && unique("#" + CSS.escape(this.id))) selector = "#" + CSS.escape(this.id);
	else {
		const parts = [];
		for (let at = this; at && at.nodeType === 1 && parts.length < 5; at = at.parentElement) {
			if (at.id && unique("#" + CSS.escape(at.id))) { parts.unshift("#" + CSS.escape(at.id)); break; }
			const same = at.parentElement ? [...at.parentElement.children].filter((child) => child.tagName === at.tagName) : [];
			parts.unshift(at.tagName.toLowerCase() + (same.length > 1 ? ":nth-of-type(" + (same.indexOf(at) + 1) + ")" : ""));
		}
		selector = parts.join(" > ");
	}
	// A password, or a field the vault filled, never has its value read.
	const secret = this.matches("[type=password],[data-kb-masked]") || this.closest("[data-kb-masked]");
	const text = secret ? "" : (this.innerText || this.value || this.alt || this.placeholder || "").replace(/\\s+/g, " ").trim().slice(0, 200);
	return JSON.stringify({ selector, text });
}`;

/** The element at a point on the bot's screen (its pixels), when the point is on the page. */
async function pointedAt(send: Send, screenX: number, screenY: number) {
	const info = await pageInfo(send);
	const { result } = await send("Runtime.evaluate", {
		expression: "JSON.stringify([screenX, screenY, outerWidth - innerWidth, outerHeight - innerHeight, devicePixelRatio, innerWidth, innerHeight])",
		returnByValue: true,
	});
	const [left, top, frameX, frameY, ratio, width, height] = JSON.parse(result.value as string) as number[];
	// The inverse of onScreen: the window's position and frame come off.
	const side = frameX! / 2;
	const x = screenX / ratio! - left! - side;
	const y = screenY / ratio! - top! - frameY! + side;
	if (x < 0 || y < 0 || x > width! || y > height!)
		return { ...info, error: "That spot is not on the page in the bot's browser (it may be Chrome's own bar, or the desktop)." };
	await send("DOM.getDocument", { depth: 0 });
	let found: { backendNodeId: number };
	try {
		found = await send("DOM.getNodeForLocation", { x: Math.round(x), y: Math.round(y), ignorePointerEventsNone: true });
	} catch {
		return { ...info, error: "Nothing on the page is there." };
	}
	const { object } = await send("DOM.resolveNode", { backendNodeId: found.backendNodeId });
	const { result: meant } = await send("Runtime.callFunctionOn", { objectId: object.objectId, functionDeclaration: MEANT_ELEMENT });
	const { node } = await send("DOM.describeNode", { objectId: meant.objectId });
	const details = await send("Runtime.callFunctionOn", { objectId: meant.objectId, functionDeclaration: ELEMENT_DETAILS, returnByValue: true });
	const { selector, text } = JSON.parse(String(details.result?.value || "{}")) as { selector?: string; text?: string };
	const ref = node.backendNodeId as number;
	const { nodes } = (await send("Accessibility.getPartialAXTree", { backendNodeId: ref, fetchRelatives: false }).catch(() => ({ nodes: [] }))) as {
		nodes: AxNode[];
	};
	const ax = nodes.find((item) => item.backendDOMNodeId === ref) ?? nodes[0];
	const role = ax?.role?.value && !SKIP_ROLES.has(ax.role.value) ? ax.role.value : String(node.localName ?? "element");
	const name = (ax?.name?.value ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
	return { ...info, element: { ref: String(ref), role, name: name || (text ?? "").slice(0, 80), ...(selector ? { selector } : {}), ...(text ? { text } : {}) } };
}

export type Send = (method: string, params?: object) => Promise<any>;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export const STALE_REF = "That ref is from an older version of the page, so nothing was done. Use a ref from the page below.";

/** Each bot's document (its main frame's load) at its last snapshot: a ref from an earlier document is refused. */
const snapshotDocuments = new Map<string, string>();
/** The lines of each bot's page (all its words, its elements and frames) at its last snapshot, for what a step changed. */
const lastSnapshots = new Map<string, { document: string; lines: string[] }>();
/** The most of a page's words kept for telling what changed. */
const DIFF_TEXT = 200_000;

const documentId = async (send: Send): Promise<string> => (await send("Page.getFrameTree")).frameTree.frame.loaderId;

/** Forgets what the bot last saw (its tab changed): its next step's result is the whole page. */
export function forgetPage(user: string): void {
	snapshotDocuments.delete(user);
	lastSnapshots.delete(user);
}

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

/** The element lines of one accessibility tree, each with its ref. */
function elementLines(nodes: readonly AxNode[], prefix = ""): string[] {
	const lines: string[] = [];
	for (const node of nodes) {
		const role = node.role?.value ?? "";
		const name = (node.name?.value ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
		if (node.ignored || SKIP_ROLES.has(role) || node.backendDOMNodeId === undefined) continue;
		if (!name && !["textbox", "combobox", "searchbox", "checkbox", "radio", "button", "link"].includes(role)) continue;
		lines.push(`${prefix}[${node.backendDOMNodeId}] ${role}${name ? ` "${name}"` : ""}`);
	}
	return lines;
}

/** The frames inside the page, depth first. */
function childFrames(tree: FrameTree): FrameTree["frame"][] {
	return (tree.childFrames ?? []).flatMap((child) => [child.frame, ...childFrames(child)]);
}

/** A frame's own words, read in a world of its own so the page's scripts cannot see the read. */
async function frameText(send: Send, frameId: string): Promise<string | undefined> {
	try {
		const { executionContextId } = await send("Page.createIsolatedWorld", { frameId, worldName: "kb-read" });
		const { result } = await send("Runtime.evaluate", {
			contextId: executionContextId,
			expression: `(document.body ? document.body.innerText : "").replace(/\\n{3,}/g, "\\n\\n").slice(0, ${FRAME_TEXT})`,
			returnByValue: true,
		});
		return String(result?.value ?? "").trim();
	} catch {
		return undefined;
	}
}

/**
 * The page as the bot reads it: its words (from `offset`, or only the part `selector` names), then its elements with
 * refs, then each frame inside it by site: a frame Chrome draws in the same page shows its words and elements, one from
 * another site (drawn apart) is named with its address, and a payment provider's card form is only named.
 */
async function snapshot(send: Send, user: string, request: { offset?: number; selector?: string } = {}) {
	// Read before the elements: a page that navigates meanwhile makes these refs stale, never the next page's valid.
	const document = await documentId(send);
	const { nodes } = (await send("Accessibility.getFullAXTree")) as { nodes: AxNode[] };
	const lines = elementLines(nodes);
	const offset = Math.max(0, Math.floor(request.offset ?? 0));
	// The page's own words first (form values are not part of innerText, so filled secrets never show).
	const { result } = await send("Runtime.evaluate", {
		expression: `(() => {
			const root = ${request.selector ? `document.querySelector(${JSON.stringify(request.selector)})` : "document.body"};
			if (!root) return JSON.stringify({ missing: true });
			const all = (root.innerText || "").replace(/\\n{3,}/g, "\\n\\n");
			// A sign-in the page shows: a password box, else a box for a one-time code.
			const shown = (el) => {
				const box = el.getBoundingClientRect();
				const style = getComputedStyle(el);
				return box.width > 1 && box.height > 1 && style.visibility !== "hidden" && style.display !== "none";
			};
			const password = [...document.querySelectorAll("input[type=password]")].some(shown);
			const code = !password && [...document.querySelectorAll(${JSON.stringify(CODE_FIELDS)})].some(shown);
			const signIn = password ? "password" : code ? "code" : "";
			return JSON.stringify({ text: all.slice(${offset}, ${offset + SNAPSHOT_TEXT}), total: all.length, all: all.slice(0, ${DIFF_TEXT}), signIn });
		})()`,
		returnByValue: true,
	});
	const read = JSON.parse(String(result?.value || "{}")) as {
		text?: string;
		total?: number;
		all?: string;
		missing?: boolean;
		signIn?: "password" | "code" | "";
	};
	if (read.missing) return { ...(await pageInfo(send)), error: `Nothing on the page matches the selector ${request.selector}.` };
	const words = (read.text ?? "").trim();
	const more = Math.max(0, (read.total ?? 0) - offset - SNAPSHOT_TEXT);
	// The frames inside the page.
	const tree = (await send("Page.getFrameTree")).frameTree as FrameTree;
	const frames = childFrames(tree);
	const frameParts: string[] = [];
	for (const frame of frames.slice(0, 10)) {
		const host = hostOf(frame.url);
		if (!host || frame.url === "about:blank") continue;
		if (PAYMENT_HOSTS.test(host)) {
			frameParts.push(`Frame from ${host}: a payment form; put a card in with fill_card, never by typing.`);
			continue;
		}
		let inner: string[] | undefined;
		try {
			inner = elementLines(((await send("Accessibility.getFullAXTree", { frameId: frame.id })) as { nodes: AxNode[] }).nodes, "  ");
		} catch {
			inner = undefined;
		}
		const said = inner === undefined ? undefined : await frameText(send, frame.id);
		frameParts.push(
			inner === undefined
				? `Frame from ${host} (another site's page inside this one; its parts cannot be listed here: open ${frame.url} to work in it).`
				: [`Frame from ${host}:`, ...(said ? [`  Text: ${said.replace(/\n/g, "\n  ")}`] : []), ...inner.slice(0, 80)].join("\n"),
		);
	}
	const capped = lines.length > SNAPSHOT_LINES ? [...lines.slice(0, SNAPSHOT_LINES), "…(more elements; scroll or read one part of the page to see others)"] : lines;
	const info = await pageInfo(send);
	const challenge = challengeOf(info.title, words, frames.map((frame) => frame.url));
	// Reading on, or one part of the page, is a read of its words: the elements and frames are the whole page's.
	const textOnly = offset > 0 || Boolean(request.selector);
	const text = [
		words ? `Page text${offset ? ` (from character ${offset})` : ""}${request.selector ? ` (${request.selector})` : ""}:\n${words}\n` : "",
		...(textOnly ? [] : [`Elements:\n${capped.join("\n")}`, ...(frameParts.length ? ["", ...frameParts] : [])]),
	]
		.filter(Boolean)
		.join("\n");
	snapshotDocuments.set(user, document);
	if (!textOnly) lastSnapshots.set(user, { document, lines: [...(read.all ?? "").split("\n"), ...capped, ...frameParts.flatMap((part) => part.split("\n"))] });
	return {
		...info,
		snapshot: text,
		...(more ? { more: offset + SNAPSHOT_TEXT } : {}),
		...(challenge ? { challenge } : {}),
		...(read.signIn ? { signIn: read.signIn } : {}),
	};
}

/**
 * The page after a step: on the same document, only the lines that changed (or that nothing did); on a new one, the
 * whole page. Keeps the step's result short on a page the bot has already read.
 */
async function afterStep(send: Send, user: string) {
	const before = lastSnapshots.get(user);
	const page = await snapshot(send, user);
	if ("error" in page || !before || before.document !== (await documentId(send))) {
		return page;
	}
	const now = lastSnapshots.get(user)!.lines;
	const was = new Set(before.lines);
	const kept = new Set(now);
	const shown = (line: string) => (line.length > 300 ? `${line.slice(0, 300)}…` : line);
	const added = now.filter((line) => line.trim() && !was.has(line));
	const removed = [...was].filter((line) => line.trim() && !kept.has(line));
	if (added.length === 0 && removed.length === 0) return { ...page, snapshot: "(The page did not change.)" };
	const changes = [...added.map((line) => `+ ${shown(line)}`), ...removed.map((line) => `- ${shown(line)}`)].join("\n");
	if (changes.length > page.snapshot.length * 0.65) {
		return page;
	}
	return {
		...page,
		snapshot: `Changes on the page (+ new, - gone; refs not shown are as before):\n${changes.length > CHANGES_TEXT ? `${changes.slice(0, CHANGES_TEXT)}\n…(more changes: read the page)` : changes}`,
	};
}

/** Each bot's downloads folder. */
export const downloadsDir = (user: string) => `/home/${user}/Downloads`;

/** The files in the bot's downloads folder, newest first (finished ones only). */
export function downloadedFiles(user: string): string[] {
	try {
		const dir = downloadsDir(user);
		return readdirSync(dir)
			.filter((name) => !name.endsWith(".crdownload") && !name.startsWith("."))
			.map((name) => ({ path: `${dir}/${name}`, at: statSync(`${dir}/${name}`).mtimeMs }))
			.sort((a, b) => b.at - a.at)
			.slice(0, 30)
			.map((file) => file.path);
	} catch {
		return [];
	}
}

/** Waits a moment for downloads a step started, and names the ones that finished. */
async function newDownloads(user: string, before: ReadonlySet<string>): Promise<string[]> {
	const inProgress = () => {
		try {
			return readdirSync(downloadsDir(user)).some((name) => name.endsWith(".crdownload"));
		} catch {
			return false;
		}
	};
	for (let i = 0; i < 20 && inProgress(); i++) await sleep(250);
	return downloadedFiles(user).filter((file) => !before.has(file));
}

/** Where a bot may upload files from: its home, the shared folder, and /tmp. */
export function uploadable(user: string, path: string): boolean {
	if (!path.startsWith("/") || path.split("/").includes("..")) return false;
	return path.startsWith(`/home/${user}/`) || path.startsWith("/home/shared/") || path.startsWith("/tmp/");
}

/** A site's own sign-in prompt waiting for an answer (HTTP sign-in), per bot. */
export type PendingAuth = { url: string; realm: string; username?: string; answer(username: string, password: string): Promise<void> };
export const pendingAuths = new Map<string, PendingAuth>();

/** What the bot is told about a site's own sign-in prompt. */
export function authNeeded(auth: PendingAuth): string {
	return `The site ${hostOf(auth.url)} asks for its own username and password${auth.realm ? ` ("${auth.realm}")` : ""} before it shows the page. Fill them from the vault with browser_act ref "auth:username" and then ref "auth:password" (vaultItem and field), or ask the owner with request_takeover: the site's sign-in box then shows on the screen.`;
}

/** One browser request on an open DevTools session (apart from browserAction so a test can drive it). */
export async function pageAction(send: Send, user: string, request: BrowserRequest) {
	await send("DOM.getDocument", { depth: 0 });
	switch (request.action) {
		case "location": {
			// While a site's own sign-in prompt waits, the page is where it is going: a vault fill checks that site.
			const auth = pendingAuths.get(user);
			return auth ? { url: auth.url, title: "" } : pageInfo(send);
		}
		case "dialog":
			return { error: "No dialog is open on the page." };
		case "navigate": {
			forgetPage(user);
			let started: Promise<unknown> = Promise.resolve();
			if (request.url === "back") await send("Runtime.evaluate", { expression: "history.back()" });
			else if (!/^https?:\/\//i.test(request.url)) return { error: "Only http and https addresses can be opened." };
			// Not awaited alone: a site's own sign-in prompt holds the navigation until it is answered.
			else started = send("Page.navigate", { url: request.url }).catch(() => undefined);
			let navigated = false;
			void started.then(() => (navigated = true));
			pendingAuths.delete(user);
			for (let i = 0; i < 100; i++) {
				if (navigated) {
					const state = await send("Runtime.evaluate", { expression: "document.readyState", returnByValue: true }).catch(() => undefined);
					if (state?.result?.value === "complete") break;
				}
				await sleep(150);
			}
			const auth = pendingAuths.get(user);
			if (auth) return { url: auth.url, title: "", error: authNeeded(auth) };
			return pageInfo(send);
		}
		case "snapshot":
			return snapshot(send, user, request);
		case "wait": {
			const until = Date.now() + Math.min(Math.max(request.ms ?? 10_000, 0), WAIT_MAX_MS);
			const check = request.text
				? `document.body ? document.body.innerText.includes(${JSON.stringify(request.text)}) : false`
				: request.url
					? `location.href.includes(${JSON.stringify(request.url)})`
					: `document.readyState === "complete"`;
			for (;;) {
				const { result } = await send("Runtime.evaluate", { expression: check, returnByValue: true }).catch(() => ({ result: undefined }));
				if (result?.value === true) {
					const page = await afterStep(send, user);
					const found = request.text ? `"${request.text}" is on the page.` : request.url ? `The address is ${(await pageInfo(send)).url}.` : "The page has loaded.";
					return "snapshot" in page && page.snapshot ? { ...page, snapshot: `${found}\n${page.snapshot}` } : page;
				}
				if (Date.now() >= until) {
					const what = request.text ? `"${request.text}" did not show` : request.url ? `the address did not reach ${request.url}` : "the page did not finish loading";
					return { ...(await snapshot(send, user)), error: `Waited, but ${what}.` };
				}
				await sleep(250);
			}
		}
		case "point":
			return pointedAt(send, request.x, request.y);
		case "evaluate": {
			// A filled login's value sits in its field, where a script could read it: no scripts on such a page.
			const masked = await send("Runtime.evaluate", { expression: "!!document.querySelector('[data-kb-masked]')", returnByValue: true });
			if (masked.result?.value === true)
				return { error: "A login was filled on this page, so scripts cannot run on it. Use the page's text and elements instead." };
			const evaluated = await send("Runtime.evaluate", {
				expression: request.script,
				returnByValue: true,
				awaitPromise: true,
				timeout: 10_000,
				userGesture: false,
			});
			if (evaluated.exceptionDetails)
				return { error: `The script failed: ${String(evaluated.exceptionDetails.exception?.description ?? evaluated.exceptionDetails.text ?? "error").slice(0, 500)}` };
			const value = JSON.stringify(evaluated.result?.value ?? null) ?? "null";
			return { ...(await pageInfo(send)), value: value.length > VALUE_TEXT ? `${value.slice(0, VALUE_TEXT)}…(cut)` : value };
		}
		case "screenshot": {
			let clip: { x: number; y: number; width: number; height: number; scale: number } | undefined;
			if (request.ref) {
				const backendNodeId = Number(request.ref);
				if (!Number.isInteger(backendNodeId) || (await staleRef(send, user, backendNodeId)))
					return { ...(await snapshot(send, user)), error: STALE_REF };
				await send("DOM.scrollIntoViewIfNeeded", { backendNodeId });
				const { model } = await send("DOM.getBoxModel", { backendNodeId });
				const quad = model.border as number[];
				const xs = [quad[0]!, quad[2]!, quad[4]!, quad[6]!];
				const ys = [quad[1]!, quad[3]!, quad[5]!, quad[7]!];
				const { result } = await send("Runtime.evaluate", { expression: "JSON.stringify([scrollX, scrollY])", returnByValue: true });
				const [scrollX, scrollY] = JSON.parse(result.value as string) as number[];
				clip = {
					x: Math.min(...xs) + scrollX!,
					y: Math.min(...ys) + scrollY!,
					width: Math.max(1, Math.max(...xs) - Math.min(...xs)),
					height: Math.max(1, Math.max(...ys) - Math.min(...ys)),
					scale: 1,
				};
			}
			const shot = await send("Page.captureScreenshot", { format: "png", ...(clip ? { clip } : {}) });
			return { ...(await pageInfo(send)), image: { data: shot.data as string, mimeType: "image/png" } };
		}
		case "upload": {
			const refused = request.paths.find((path) => !uploadable(user, path));
			if (refused) return { error: `${refused} cannot be uploaded: only files in your home folder, /home/shared or /tmp can.` };
			const backendNodeId = Number(request.ref);
			if (!Number.isInteger(backendNodeId) || (await staleRef(send, user, backendNodeId)))
				return { ...(await snapshot(send, user)), error: STALE_REF };
			try {
				await send("DOM.setFileInputFiles", { files: request.paths, backendNodeId });
			} catch {
				return { ...(await snapshot(send, user)), error: "That element is not a file field. Use the one marked as a button or file input for uploads." };
			}
			await sleep(300);
			return afterStep(send, user);
		}
		case "downloads":
			return { ...(await pageInfo(send)), downloads: downloadedFiles(user) };
		case "tabs":
		case "tab":
		case "record":
			return { error: "Tabs and videos are answered by the browser." };
		case "act":
		case "fill": {
			if (request.action === "act" && request.do === "scroll" && request.ref === "page") {
				const up = /up/i.test(request.text ?? "");
				await send("Runtime.evaluate", { expression: `window.scrollBy(0, ${up ? -1 : 1} * Math.round(innerHeight * 0.8))` });
				await sleep(200);
				return pageInfo(send);
			}
			// A site's own sign-in prompt: the username is kept until the password comes, then both answer it.
			if (request.action === "fill" && request.ref.startsWith("auth:")) {
				const auth = pendingAuths.get(user);
				if (!auth) return { error: "No site is asking for its own sign-in now." };
				if (request.ref === "auth:username") {
					auth.username = request.secret;
					return { url: auth.url, title: "" };
				}
				pendingAuths.delete(user);
				forgetPage(user);
				await auth.answer(auth.username ?? "", request.secret);
				await sleep(300);
				for (let i = 0; i < 60; i++) {
					const state = await send("Runtime.evaluate", { expression: "document.readyState", returnByValue: true }).catch(() => undefined);
					if (state?.result?.value === "complete") break;
					await sleep(150);
				}
				return snapshot(send, user);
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
			return act(send, user, request, backendNodeId);
		}
	}
}

/** One step on a ref. Once input has gone in, a failure may have happened anyway: the result says so. */
async function act(send: Send, user: string, request: Extract<BrowserRequest, { action: "act" }>, backendNodeId: number) {
	let started = false;
	const downloadsBefore = new Set(downloadedFiles(user));
	try {
		if (request.do === "type" || request.do === "press") {
			await send("DOM.focus", { backendNodeId });
			started = true;
			if (request.do === "type") await send("Input.insertText", { text: request.text ?? "" });
			else {
				const name = request.text ?? "Enter";
				const key = KEYS[name] ?? { key: name, code: name, keyCode: 0, ...(name.length === 1 ? { text: name } : {}) };
				await send("Input.dispatchKeyEvent", { type: "keyDown", key: key.key, code: key.code, windowsVirtualKeyCode: key.keyCode, ...(key.text ? { text: key.text } : {}) });
				await send("Input.dispatchKeyEvent", { type: "keyUp", key: key.key, code: key.code, windowsVirtualKeyCode: key.keyCode });
			}
			await sleep(300);
			// Typing changes only the field: the page's words stay. A key (Enter) may submit, so it shows what changed.
			return request.do === "type" ? pageInfo(send) : withDownloads(await afterStep(send, user), user, downloadsBefore);
		}
		if (request.do === "scroll") {
			await send("DOM.scrollIntoViewIfNeeded", { backendNodeId });
			await sleep(200);
			return pageInfo(send);
		}
		if (request.do === "select") {
			const { object } = await send("DOM.resolveNode", { backendNodeId });
			started = true;
			await send("Runtime.callFunctionOn", {
				objectId: object.objectId,
				arguments: [{ value: request.text ?? "" }],
				functionDeclaration:
					"function (wanted) { const option = [...this.options].find((o) => o.value === wanted || o.label === wanted); if (option) { this.value = option.value; this.dispatchEvent(new Event('input', { bubbles: true })); this.dispatchEvent(new Event('change', { bubbles: true })); } }",
			});
			await sleep(300);
			return afterStep(send, user);
		}
		if (request.do === "check" || request.do === "uncheck") {
			const { object } = await send("DOM.resolveNode", { backendNodeId });
			const { result } = await send("Runtime.callFunctionOn", {
				objectId: object.objectId,
				functionDeclaration:
					"function () { return 'checked' in this ? this.checked : this.getAttribute('aria-checked') === 'true'; }",
				returnByValue: true,
			});
			// Already as asked: nothing to press.
			if ((result.value === true) === (request.do === "check")) return { ...(await pageInfo(send)), snapshot: `It was already ${request.do}ed.` };
		}
		const { x, y } = await center(send, backendNodeId);
		await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
		if (request.do === "drag") {
			const target = Number(request.to);
			if (!Number.isInteger(target) || (await staleRef(send, user, target))) return { ...(await snapshot(send, user)), error: STALE_REF };
			const end = await center(send, target);
			started = true;
			await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
			for (let step = 1; step <= 10; step++)
				await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: x + ((end.x - x) * step) / 10, y: y + ((end.y - y) * step) / 10, button: "left", buttons: 1 });
			await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: end.x, y: end.y, button: "left", clickCount: 1 });
		} else if (request.do !== "hover") {
			const button = request.do === "right_click" ? "right" : "left";
			const times = request.do === "double_click" ? 2 : 1;
			started = true;
			for (let count = 1; count <= times; count++)
				for (const type of ["mousePressed", "mouseReleased"])
					await send("Input.dispatchMouseEvent", { type, x, y, button, clickCount: count });
		}
		await sleep(300);
		const pointer = await onScreen(send, x, y);
		if (request.do === "hover") return { ...(await pageInfo(send)), pointer };
		return { ...(await withDownloads(await afterStep(send, user), user, downloadsBefore)), pointer };
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		return started
			? { error: `The ${request.do.replace("_", " ")} stopped partway (${reason}).`, uncertain: true }
			: { error: `The ${request.do.replace("_", " ")} could not start (${reason}).` };
	}
}

/** A step's result with the downloads it finished. */
async function withDownloads<T extends object>(page: T, user: string, before: ReadonlySet<string>): Promise<T & { downloads?: string[] }> {
	const finished = await newDownloads(user, before);
	return finished.length ? { ...page, downloads: finished } : page;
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

/** Whether a dialog is known to be open on the bot's page. */
export const dialogOpen = (user: string) => openDialogs.has(user);

/**
 * One browser request with the page's dialogs in view. A dialog stops the page's scripts, so every later step would
 * wait on it: a request made while one is open, or one that opens it, returns at once with what it says, and the bot
 * answers it with a dialog request. A page that does not answer is reported rather than waited on. A leave-this-page
 * check raised by the bot's own navigation is accepted. While a site's own sign-in prompt waits, every request but its
 * fill (and where the page is) says so.
 */
export async function pageRequest(send: Send, on: On, user: string, request: BrowserRequest) {
	const auth = pendingAuths.get(user);
	if (auth && request.action !== "location" && !(request.action === "fill" && request.ref.startsWith("auth:")) && request.action !== "navigate")
		return { url: auth.url, title: "", error: authNeeded(auth) };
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
