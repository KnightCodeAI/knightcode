// Each bot's Chrome: started as the bot's user on its own display, reached over the DevTools protocol on its loopback
// debugging port, and closed cleanly before a save. What a request does on a page is in page.ts.
// The bot works in one tab at a time and may open, switch to and close others; a tab the page opens (a popup) is
// followed, and the opener is where it goes back to when that tab closes. A page that stops answering twice is closed
// and opened again; a Chrome that stops answering is ended and started again on the same profile. Sign-ins that live
// only in session cookies are written into the profile before a save and put back when Chrome starts again.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { chromeFlags } from "../desktop/chrome-flags.ts";
import { ensureSession, RUNUSER, run, type Session } from "./desktop.ts";
import { startRecording, stopAllRecordings, stopRecording } from "./record.ts";
import {
	type BrowserRequest,
	dialogOpen,
	downloadsDir,
	forgetPage,
	NOT_ANSWERING,
	type On,
	pageRequest,
	pendingAuths,
	type Send,
	watchDialogs,
} from "./page.ts";

export type { BrowserRequest };

/** How long Chrome may take to answer DevTools before it counts as not answering. */
const ANSWER_MS = 2_000;
/** Times in a row Chrome may not answer before it is ended and started again. */
const HUNG_TIMES = 3;
/** How long after the bot was told of a site's own sign-in prompt Chrome shows it on the screen instead (for the owner). */
const AUTH_WAIT_MS = 60_000;
/** Within this, a page that stops answering a second time is closed and opened again. */
const PAGE_HUNG_AGAIN_MS = 2 * 60_000;

type TargetInfo = { targetId: string; type: string; title: string; url: string; openerId?: string };

const sessionCookiesFile = (user: string) => `/home/${user}/.config/kb-session-cookies.json`;

async function answering(session: Session): Promise<boolean> {
	try {
		const response = await fetch(`http://127.0.0.1:${session.debugPort}/json/version`, { signal: AbortSignal.timeout(ANSWER_MS) });
		return response.ok;
	} catch {
		return false;
	}
}

/** The browser-wide DevTools address. */
async function browserUrl(session: Session): Promise<string | undefined> {
	try {
		const version = (await (
			await fetch(`http://127.0.0.1:${session.debugPort}/json/version`, { signal: AbortSignal.timeout(ANSWER_MS) })
		).json()) as { webSocketDebuggerUrl: string };
		return version.webSocketDebuggerUrl;
	} catch {
		return undefined;
	}
}

async function debugTarget(session: Session): Promise<string | undefined> {
	try {
		const targets = (await (
			await fetch(`http://127.0.0.1:${session.debugPort}/json`, { signal: AbortSignal.timeout(ANSWER_MS) })
		).json()) as {
			type: string;
			webSocketDebuggerUrl?: string;
		}[];
		return targets.find((target) => target.type === "page")?.webSocketDebuggerUrl;
	} catch {
		return undefined;
	}
}

/** Times in a row each bot's Chrome did not answer while running. */
const unanswered = new Map<string, number>();

/** Whether the bot's Chrome has a live process (a closed Chrome's processes linger as zombies nobody reaps). */
async function chromeRunning(user: string): Promise<boolean> {
	const { stdout } = await run(["ps", "-u", user, "-o", "stat=,comm="]);
	return stdout.split("\n").some((line) => {
		const [stat, command] = line.trim().split(/\s+/);
		return command === "chrome" && !stat?.startsWith("Z");
	});
}

/**
 * The bot's Chrome, started as the bot's user on its own display when it is not running. Its flags are also written to
 * the user's ~/.config/kb-chrome.args, which the desktop's Chrome launcher (kb-chrome) reads, so a Chrome the owner
 * reopens from the panel is the same browser the bot's tools drive. A Chrome that runs but has stopped answering is
 * ended once it has failed to answer a few times in a row, and started again on the same profile.
 */
export async function ensureChrome(user: string): Promise<{ session: Session; target: string }> {
	const session = await ensureSession(user);
	let target = await debugTarget(session);
	if (target) {
		unanswered.delete(user);
		return { session, target };
	}
	// A Chrome that is closing (after a save) is let finish before anything is decided.
	for (let i = 0; i < 150 && (await chromeRunning(user)) && !(await answering(session)); i++) await Bun.sleep(100);
	target = await debugTarget(session);
	if (target) {
		unanswered.delete(user);
		return { session, target };
	}
	if (await chromeRunning(user)) {
		const times = (unanswered.get(user) ?? 0) + 1;
		unanswered.set(user, times);
		if (times < HUNG_TIMES) {
			console.error(`bridge: ${user}'s Chrome is busy:`, (await run(["pgrep", "-a", "-u", user])).stdout.slice(0, 1_500));
			throw new Error("The browser is busy and did not answer; try again in a moment.");
		}
		console.error(`bridge: ${user}'s Chrome stopped answering; starting it again`);
		await run(["pkill", "-KILL", "-u", user, "-x", "chrome"]);
		for (let i = 0; i < 30 && (await chromeRunning(user)); i++) await Bun.sleep(100);
	}
	unanswered.delete(user);
	const flags = chromeFlags({
		profileDir: `/home/${user}/.config/chromium`,
		debugPort: session.debugPort,
		language: process.env.KB_LANGUAGE,
		proxy: process.env.KB_PROXY || undefined,
	});
	mkdirSync(`/home/${user}/.config`, { recursive: true });
	writeFileSync(`/home/${user}/.config/kb-chrome.args`, `${flags.join("\n")}\n`);
	mkdirSync(downloadsDir(user), { recursive: true });
	await run(["chown", `${user}:${user}`, `/home/${user}/.config`, `/home/${user}/.config/kb-chrome.args`, downloadsDir(user)]);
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
	await afterStart(user, session);
	return { session, target };
}

/** Once Chrome is up: downloads go to the bot's Downloads folder, and the sign-ins kept from before are put back. */
async function afterStart(user: string, session: Session): Promise<void> {
	const url = await browserUrl(session);
	if (!url) return;
	await devtools(url, async (send) => {
		await send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloadsDir(user) }).catch(() => undefined);
		const file = sessionCookiesFile(user);
		if (!existsSync(file)) return;
		try {
			const cookies = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>[];
			if (cookies.length) await send("Storage.setCookies", { cookies });
		} catch (error) {
			console.error(`bridge: ${user}'s session cookies were not put back`, error);
		} finally {
			rmSync(file, { force: true });
		}
	}).catch(() => undefined);
}

/** An open DevTools session: send a command and await its result, hear an event, close it. */
type Connection = { url: string; socket: WebSocket; send: Send; on: On };

/** A DevTools session on `url`. */
async function connect(url: string): Promise<Connection> {
	const socket = new WebSocket(url);
	await new Promise<void>((resolve, reject) => {
		socket.addEventListener("open", () => resolve(), { once: true });
		socket.addEventListener("error", () => reject(new Error("DevTools connection failed")), { once: true });
	});
	let next = 1;
	const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
	const listeners = new Map<string, ((params: any) => void)[]>();
	socket.addEventListener("message", (event) => {
		const message = JSON.parse(String(event.data)) as {
			id?: number;
			result?: unknown;
			error?: { message: string };
			method?: string;
			params?: unknown;
		};
		if (message.method) for (const listener of [...(listeners.get(message.method) ?? [])]) listener(message.params ?? {});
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
	// A command on a closed session would wait for ever: it fails instead.
	socket.addEventListener("close", () => {
		for (const waiter of pending.values()) waiter.reject(new Error("DevTools connection closed"));
		pending.clear();
	});
	const on: On = (method, handler) => {
		listeners.set(method, [...(listeners.get(method) ?? []), handler]);
		return () => listeners.set(method, (listeners.get(method) ?? []).filter((item) => item !== handler));
	};
	return { url, socket, send, on };
}

/** One short DevTools session: `use` runs on it, and it closes after. */
async function devtools<T>(url: string, use: (send: Send) => Promise<T>): Promise<T> {
	const connection = await connect(url);
	try {
		return await use(connection.send);
	} finally {
		connection.socket.close();
	}
}

/**
 * Each bot's lasting session on its page, with page events on from the start: a dialog is heard whenever it opens,
 * and answered on the same session (Chrome tells a session opened while a dialog shows nothing, and takes no answer
 * on it). Opened again when the page or Chrome changed, or the session closed. It also hears a site's own sign-in
 * prompt (HTTP sign-in), which waits for the bot's vault fill; unanswered for a minute, Chrome shows it on the screen.
 */
const lasting = new Map<string, Connection>();

async function pageSession(user: string, target: string): Promise<Connection> {
	const have = lasting.get(user);
	if (have && have.url === target && have.socket.readyState === WebSocket.OPEN) return have;
	have?.socket.close();
	const connection = await connect(target);
	connection.socket.addEventListener("close", () => {
		if (lasting.get(user) === connection) lasting.delete(user);
	});
	watchDialogs(connection.on, user);
	void connection.send("Page.enable").catch(() => undefined);
	// Every request goes on at once; one to a site the bot signed in to by its own prompt carries that sign-in.
	connection.on("Fetch.requestPaused", (params: { requestId: string; request: { url: string; headers: Record<string, string> } }) => {
		const header = httpSignIns.get(user)?.get(originOf(params.request.url));
		void connection
			.send("Fetch.continueRequest", {
				requestId: params.requestId,
				...(header
					? { headers: Object.entries({ ...params.request.headers, Authorization: header }).map(([name, value]) => ({ name, value })) }
					: {}),
			})
			.catch(() => undefined);
	});
	// A site's own sign-in prompt is answered "no" at once, so the page never hangs on it, and the bot is told: it fills
	// the login from the vault, and the page is opened again with it. Left unfilled a while, the next prompt from that
	// site shows on the screen, where the owner can sign in by hand.
	connection.on(
		"Fetch.authRequired",
		(params: { requestId: string; request: { url: string }; authChallenge: { source?: string; realm?: string } }) => {
			const respond = (authChallengeResponse: object) =>
				connection.send("Fetch.continueWithAuth", { requestId: params.requestId, authChallengeResponse }).catch(() => undefined);
			// The computer's own proxy is not the site's to ask about.
			if (params.authChallenge.source === "Proxy") return void respond({ response: "Default" });
			const origin = originOf(params.request.url);
			const told = authTold.get(`${user} ${origin}`);
			if (told !== undefined && Date.now() - told > AUTH_WAIT_MS) return void respond({ response: "Default" });
			if (told === undefined) authTold.set(`${user} ${origin}`, Date.now());
			const url = params.request.url;
			pendingAuths.set(user, {
				url,
				realm: params.authChallenge.realm ?? "",
				answer: async (username, password) => {
					const signIns = httpSignIns.get(user) ?? new Map<string, string>();
					signIns.set(origin, `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`);
					httpSignIns.set(user, signIns);
					authTold.delete(`${user} ${origin}`);
					await connection.send("Page.navigate", { url });
				},
			});
			void respond({ response: "CancelAuth" });
		},
	);
	void connection.send("Fetch.enable", { handleAuthRequests: true, patterns: [{ urlPattern: "*" }] }).catch(() => undefined);
	lasting.set(user, connection);
	return connection;
}

/** Each bot's sign-ins to sites by their own prompt (HTTP sign-in), by origin: kept in memory only. */
const httpSignIns = new Map<string, Map<string, string>>();
/** When each bot was first told of a site's own sign-in prompt, by "user origin". */
const authTold = new Map<string, number>();

const originOf = (url: string) => {
	try {
		return new URL(url).origin;
	} catch {
		return "";
	}
};

/** Each bot's tab, its opener for each tab a page opened, and the tabs it has seen. */
const activeTargets = new Map<string, string>();
const openers = new Map<string, string>();
const knownTargets = new Map<string, Set<string>>();

/** A tab's short id, as the bot names it. */
const tabId = (targetId: string) => `t${targetId.slice(0, 6).toLowerCase()}`;

const pageUrl = (session: Session, targetId: string) => `ws://127.0.0.1:${session.debugPort}/devtools/page/${targetId}`;

async function pageTargets(url: string): Promise<TargetInfo[]> {
	const { targetInfos } = (await devtools(url, (send) => send("Target.getTargets"))) as { targetInfos: TargetInfo[] };
	return targetInfos.filter((info) => info.type === "page" && !/^(devtools|chrome-extension|chrome-untrusted):/.test(info.url));
}

/**
 * The tab the bot works in. A tab the bot's page opened since its last request is followed (the opener stays open);
 * when its tab closed, it goes back to that tab's opener, or the newest tab. The tab it works in is the one in front.
 */
async function currentTab(user: string, session: Session): Promise<{ target: TargetInfo; all: TargetInfo[]; note?: string }> {
	const url = await browserUrl(session);
	if (!url) throw new Error("The browser did not answer.");
	let all = await pageTargets(url);
	if (all.length === 0) {
		await devtools(url, (send) => send("Target.createTarget", { url: "about:blank" }));
		all = await pageTargets(url);
	}
	for (const info of all) if (info.openerId) openers.set(info.targetId, info.openerId);
	const known = knownTargets.get(user);
	const was = activeTargets.get(user);
	let target = all.find((info) => info.targetId === was);
	let note: string | undefined;
	if (known && target) {
		const opened = all.filter((info) => !known.has(info.targetId) && info.openerId === target!.targetId);
		const newest = opened.at(-1);
		if (newest) {
			note = `The page opened a new tab, "${newest.title || newest.url}"; you are in it now. The tab it came from stays open as [${tabId(target.targetId)}].`;
			target = newest;
		}
	}
	if (!target) {
		const opener = was ? openers.get(was) : undefined;
		target = all.find((info) => info.targetId === opener) ?? all.at(-1)!;
		if (was) note = `That tab closed; you are back in "${target.title || target.url}" [${tabId(target.targetId)}].`;
	}
	knownTargets.set(user, new Set(all.map((info) => info.targetId)));
	if (was !== target.targetId) await useTab(user, url, target.targetId);
	return { target, all, ...(note ? { note } : {}) };
}

/** Makes `targetId` the bot's tab, in front on its screen. */
async function useTab(user: string, url: string, targetId: string): Promise<void> {
	activeTargets.set(user, targetId);
	forgetPage(user);
	await devtools(url, (send) => send("Target.activateTarget", { targetId })).catch(() => undefined);
}

const tabsOf = (all: readonly TargetInfo[], active: string) =>
	all.map((info) => ({ id: tabId(info.targetId), url: info.url, title: info.title, active: info.targetId === active }));

/** When each bot's page last stopped answering. */
const hungAt = new Map<string, number>();

export async function browserAction(user: string, request: BrowserRequest): Promise<Record<string, unknown>> {
	const { session } = await ensureChrome(user);
	const url = await browserUrl(session);
	if (!url) throw new Error("The browser did not answer.");
	if (request.action === "tabs") {
		const { target, all, note } = await currentTab(user, session);
		return { tabs: tabsOf(all, target.targetId), ...(note ? { tabNote: note } : {}) };
	}
	if (request.action === "tab") {
		const { target, all } = await currentTab(user, session);
		const chosen = all.find((info) => tabId(info.targetId) === request.id.trim().toLowerCase());
		if (!chosen) return { error: `No tab ${request.id}. Your tabs:`, tabs: tabsOf(all, target.targetId) };
		if (request.close) {
			if (all.length === 1) return { error: "That is your only tab; open another page in it instead." };
			await devtools(url, (send) => send("Target.closeTarget", { targetId: chosen.targetId }));
			knownTargets.get(user)?.delete(chosen.targetId);
			const left = all.filter((info) => info.targetId !== chosen.targetId);
			if (chosen.targetId === target.targetId) await useTab(user, url, (left.find((info) => info.targetId === openers.get(chosen.targetId)) ?? left.at(-1)!).targetId);
			const now = await currentTab(user, session);
			return { tabs: tabsOf(now.all, now.target.targetId) };
		}
		await useTab(user, url, chosen.targetId);
		return onPage(user, session, chosen, { action: "snapshot" }, `You are in tab [${tabId(chosen.targetId)}] now.`);
	}
	// The owner pointed at a spot on the bot's screen: its share of the screen becomes the display's pixels.
	if (request.action === "point") {
		const geometry = await run([RUNUSER, "-u", user, "--", "xdotool", "getdisplaygeometry"], {
			env: { DISPLAY: `:${session.display}`, XAUTHORITY: `/home/${user}/.Xauthority` },
		});
		const [width, height] = geometry.stdout.trim().split(/\s+/).map(Number);
		if (!width || !height) return { error: "The bot's screen size is not known." };
		const { target } = await currentTab(user, session);
		return onPage(user, session, target, { action: "point", x: request.x * width, y: request.y * height });
	}
	// A video of the bot's tab, on a session of its own.
	if (request.action === "record") {
		if (request.stop) return { recording: await stopRecording(user) };
		const { target, note } = await currentTab(user, session);
		const recording = await startRecording(user, pageUrl(session, target.targetId), connect);
		return { url: target.url, title: target.title, recording, ...(note ? { tabNote: note } : {}) };
	}
	if (request.action === "navigate" && request.newTab) {
		const { targetId } = (await devtools(url, (send) => send("Target.createTarget", { url: "about:blank" }))) as { targetId: string };
		knownTargets.get(user)?.add(targetId);
		await useTab(user, url, targetId);
		const { target } = await currentTab(user, session);
		return onPage(user, session, target, { action: "navigate", url: request.url }, `Opened a new tab [${tabId(targetId)}].`);
	}
	const { target, note } = await currentTab(user, session);
	return onPage(user, session, target, request, note);
}

/** One request on the bot's tab: a popup a step opened is followed, and a page stuck twice is opened again. */
async function onPage(user: string, session: Session, target: TargetInfo, request: BrowserRequest, note?: string): Promise<Record<string, unknown>> {
	const { send, on } = await pageSession(user, pageUrl(session, target.targetId));
	const result = (await pageRequest(send, on, user, request)) as Record<string, unknown>;
	if (result.error === NOT_ANSWERING && !dialogOpen(user)) {
		const last = hungAt.get(user);
		hungAt.set(user, Date.now());
		if (last !== undefined && Date.now() - last < PAGE_HUNG_AGAIN_MS) {
			hungAt.delete(user);
			return reopen(user, session, target);
		}
	}
	// A step may have opened a tab (a link to a new window, a sign-in popup): the bot goes on in it.
	if (request.action === "act") {
		const after = await currentTab(user, session);
		if (after.target.targetId !== target.targetId && after.note) {
			const { send: sendThere, on: onThere } = await pageSession(user, pageUrl(session, after.target.targetId));
			const page = await pageRequest(sendThere, onThere, user, { action: "snapshot" });
			return { ...page, tabNote: after.note, ...(result.downloads ? { downloads: result.downloads } : {}) };
		}
	}
	return note ? { ...result, tabNote: note } : result;
}

/** A page that stopped answering again: closed, and its address opened in a new tab. */
async function reopen(user: string, session: Session, target: TargetInfo): Promise<Record<string, unknown>> {
	const url = await browserUrl(session);
	if (!url) throw new Error("The browser did not answer.");
	await devtools(url, (send) => send("Target.closeTarget", { targetId: target.targetId })).catch(() => undefined);
	const { targetId } = (await devtools(url, (send) => send("Target.createTarget", { url: /^https?:/.test(target.url) ? target.url : "about:blank" }))) as {
		targetId: string;
	};
	knownTargets.get(user)?.add(targetId);
	await useTab(user, url, targetId);
	await Bun.sleep(1_500);
	const { send, on } = await pageSession(user, pageUrl(session, targetId));
	const page = await pageRequest(send, on, user, { action: "snapshot" });
	return {
		...page,
		error: "The page stopped answering, so it was closed and opened again. Anything not yet saved on it is gone: look at it before going on.",
		uncertain: true,
	};
}

/**
 * Closes every bot's Chrome cleanly before a save, so profiles on disk are consistent. Sign-ins kept only in session
 * cookies (which Chrome drops when it closes) are written to the profile first and put back on its next start.
 */
export async function quiesceBrowsers(sessions: Session[]): Promise<void> {
	// Videos under way end first: each is kept for its bot to take.
	await stopAllRecordings();
	await Promise.all(
		sessions.map(async (session) => {
			const target = await debugTarget(session);
			if (!target) return;
			try {
				const url = await browserUrl(session);
				if (!url) throw new Error("no browser address");
				await devtools(url, async (send) => {
					await keepSessionCookies(session.user, send).catch((error: unknown) =>
						console.error(`bridge: ${session.user}'s session cookies were not kept`, error),
					);
					await send("Browser.close").catch(() => undefined);
				});
			} catch {
				await run(["pkill", "-TERM", "-u", session.user, "chrome"]);
			}
			lasting.get(session.user)?.socket.close();
			activeTargets.delete(session.user);
			knownTargets.delete(session.user);
			for (let i = 0; i < 50 && (await debugTarget(session)); i++) await Bun.sleep(100);
			for (let i = 0; i < 150 && (await chromeRunning(session.user)); i++) await Bun.sleep(100);
		}),
	);
}

/** The session cookies a cookie list holds, as Storage.setCookies takes them back. */
export function sessionCookies(cookies: readonly Record<string, unknown>[]): Record<string, unknown>[] {
	const kept = ["name", "value", "domain", "path", "secure", "httpOnly", "sameSite", "priority", "sourceScheme", "sourcePort", "partitionKey"];
	return cookies
		.filter((cookie) => cookie.session === true)
		.map((cookie) => Object.fromEntries(kept.filter((key) => cookie[key] !== undefined).map((key) => [key, cookie[key]])));
}

async function keepSessionCookies(user: string, send: Send): Promise<void> {
	const { cookies } = (await send("Storage.getCookies")) as { cookies: Record<string, unknown>[] };
	const kept = sessionCookies(cookies);
	if (kept.length === 0) return;
	const file = sessionCookiesFile(user);
	writeFileSync(file, JSON.stringify(kept), { mode: 0o600 });
	await run(["chown", `${user}:${user}`, file]);
}
