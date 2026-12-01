// Each bot's Chrome: started as the bot's user on its own display, reached over the DevTools protocol on its loopback
// debugging port, and closed cleanly before a save. What a request does on a page is in page.ts.
import { mkdirSync, writeFileSync } from "node:fs";
import { chromeFlags } from "../desktop/chrome-flags.ts";
import { ensureSession, RUNUSER, run, type Session } from "./desktop.ts";
import { type BrowserRequest, type On, pageRequest, type Send, watchDialogs } from "./page.ts";

export type { BrowserRequest };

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
 * on it). Opened again when the page or Chrome changed, or the session closed.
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
	lasting.set(user, connection);
	return connection;
}

export async function browserAction(user: string, request: BrowserRequest) {
	const { target } = await ensureChrome(user);
	const { send, on } = await pageSession(user, target);
	return pageRequest(send, on, user, request);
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
