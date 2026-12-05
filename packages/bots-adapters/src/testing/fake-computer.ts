// Tests only. A computer provider that keeps the computer's state in memory and models what the image guarantees: one OS
// user per bot, homes readable only by their owner, a group-writable shared folder. Its transports are simple shells
// over that model (`read`/`write` commands), enough to test the computer's life and isolation rules. Copied from the
// Worker's computer/provider.ts (FakeComputerProvider); its VNC server is a channel, and screen URLs are the screens'.
import type { Transport } from "@knightcode/env";
import {
	type BrowserRequest,
	type BrowserResult,
	chromeProfileDir,
	type ComputerProvider,
	SHARED_DIR,
	type SnapshotHandle,
	type VncChannel,
} from "@knightcode/bots-core/computers";

type FakeFile = { owner: string; mode: number; data: string };

/**
 * A provider that keeps the computer's state in memory and models what the image guarantees: one OS user per bot,
 * homes readable only by their owner, a group-writable shared folder. Its transports are simple shells over that
 * model (`read`/`write` commands), enough to test the object's lifecycle and isolation rules.
 */
/** A site whose pages list named elements, with refs new on each visit (saved steps find them again by name). */
export const STEPS_SITE = "steps.example";
const STEPS_ELEMENTS = [
	{ role: "textbox", name: "Search" },
	{ role: "button", name: "Search" },
	{ role: "link", name: "Statements" },
	{ role: "button", name: "Download statement" },
	{ role: "textbox", name: "Password" },
];

export class FakeComputerProvider implements ComputerProvider {
	/** Unlike E2B, a stopped fake keeps nothing: sleeping saves first, as a Docker computer does. */
	readonly keepsMemory = false;
	running = false;
	provisioned = false;
	readonly calls: string[] = [];
	readonly files = new Map<string, FakeFile>();
	readonly users = new Set<string>();
	workspace: Uint8Array = new Uint8Array();
	readonly snapshots: SnapshotHandle[] = [];
	/** What was done on the steps site's elements, by name: what a replay found again. */
	readonly stepsActs: { do: string; name: string; text?: string }[] = [];
	/** Each bot user's visits to the steps site, in hundreds: its refs start at 101 on its first visit. */
	readonly #stepsVisits = new Map<string, number>();
	/** The titles of pages that really loaded (through the home route), by bot user and address. */
	readonly #loadedTitles = new Map<string, string>();
	/** When each bot user's tab video started, while one runs. */
	readonly #recording = new Map<string, number>();
	/** The bytes each open screen sent the display, after the screen's filter. */
	readonly vncReceived: Uint8Array[] = [];

	/**
	 * What a real machine keeps whichever process reaches it: its disk and users, whether it runs, its save and its
	 * snapshots. The calls and requests logged for tests stay with the process that made them.
	 */
	saveState(): string {
		return JSON.stringify({
			running: this.running,
			provisioned: this.provisioned,
			files: [...this.files],
			users: [...this.users],
			workspace: new TextDecoder().decode(this.workspace),
			snapshots: this.snapshots,
			snapshotDisks: [...this.#snapshotDisks],
			loadedTitles: [...this.#loadedTitles],
		});
	}
	loadState(saved: string): void {
		const state = JSON.parse(saved) as {
			running: boolean;
			provisioned: boolean;
			files: [string, FakeFile][];
			users: string[];
			workspace: string;
			snapshots: SnapshotHandle[];
			snapshotDisks: [string, string][];
			loadedTitles: [string, string][];
		};
		this.running = state.running;
		this.provisioned = state.provisioned;
		this.files.clear();
		for (const [path, file] of state.files) this.files.set(path, file);
		this.users.clear();
		for (const user of state.users) this.users.add(user);
		this.workspace = new TextEncoder().encode(state.workspace);
		this.snapshots.splice(0, this.snapshots.length, ...state.snapshots);
		this.#snapshotDisks.clear();
		for (const [id, disk] of state.snapshotDisks) this.#snapshotDisks.set(id, disk);
		this.#loadedTitles.clear();
		for (const [key, title] of state.loadedTitles) this.#loadedTitles.set(key, title);
	}

	async provision(id: string) {
		this.calls.push(`provision:${id}`);
		this.provisioned = true;
		this.running = true;
		// A new container: an empty disk until a save is imported.
		this.files.clear();
		this.users.clear();
	}
	async reconnect(id: string) {
		this.calls.push(`reconnect:${id}`);
		return this.running;
	}
	/** Models E2B's deadline: a test stops the machine underneath (`running = false`), as E2B does at it. */
	async keepAlive(id: string) {
		this.calls.push(`keep-alive:${id}`);
		return this.running;
	}
	async stop(id: string) {
		this.calls.push(`stop:${id}`);
		this.running = false;
		// The container and its disk are gone; only the save (archive or snapshot) brings them back.
		this.files.clear();
		this.users.clear();
	}
	async destroy(id: string) {
		this.calls.push(`destroy:${id}`);
		this.running = false;
		this.provisioned = false;
	}

	/** Creates `botUser` as the image's bridge does: a 700 home and a Chrome profile in it. */
	addUser(botUser: string) {
		if (this.users.has(botUser)) return;
		this.users.add(botUser);
		this.files.set(`${chromeProfileDir(botUser)}/Default/Cookies`, {
			owner: botUser,
			mode: 0o600,
			data: `cookies of ${botUser}`,
		});
	}

	/** Whether `user` may read `path` under the model: its own home, or the shared folder. */
	canRead(user: string, path: string): boolean {
		const file = this.files.get(path);
		if (!file) return false;
		if (path.startsWith(`${SHARED_DIR}/`)) return true;
		const home = /^\/home\/([^/]+)\//.exec(path)?.[1];
		return home === user && file.owner === user;
	}

	async transport(id: string, botUser: string): Promise<Transport> {
		if (!this.running) throw new Error("the computer is not running");
		this.calls.push(`transport:${id}:${botUser}`);
		this.addUser(botUser);
		const listeners = new Set<(frame: Uint8Array) => void>();
		const closers = new Set<(reason: string) => void>();
		const encoder = new TextEncoder();
		return {
			// One JSON command per frame: {"read": path} or {"write": path, "data": text}.
			send: (frame) => {
				const command = JSON.parse(new TextDecoder().decode(frame)) as { read?: string; write?: string; data?: string };
				let reply: unknown;
				if (command.read !== undefined)
					reply = this.canRead(botUser, command.read)
						? { ok: true, data: this.files.get(command.read)!.data }
						: { ok: false, error: "EACCES: permission denied" };
				else if (command.write !== undefined) {
					const home = /^\/home\/([^/]+)\//.exec(command.write)?.[1];
					if (home !== botUser && !command.write.startsWith(`${SHARED_DIR}/`))
						reply = { ok: false, error: "EACCES: permission denied" };
					else {
						this.files.set(command.write, { owner: botUser, mode: 0o644, data: command.data ?? "" });
						reply = { ok: true };
					}
				}
				queueMicrotask(() => {
					for (const listener of listeners) listener(encoder.encode(JSON.stringify(reply)));
				});
			},
			onFrame: (listener) => void listeners.add(listener),
			onClose: (listener) => void closers.add(listener),
			close: () => {
				for (const listener of closers) listener("closed");
			},
		};
	}

	/** A VNC server that completes the handshake (no security, a 1280x800 desktop) and records input after it. */
	async vnc(id: string, botUser: string): Promise<VncChannel> {
		this.calls.push(`vnc:${id}:${botUser}`);
		let toViewer: ((data: Uint8Array) => void) | undefined;
		const early: Uint8Array[] = [];
		const closers = new Set<() => void>();
		let stage = 0;
		const say = (data: Uint8Array) => (toViewer ? toViewer(data) : early.push(data));
		say(new TextEncoder().encode("RFB 003.008\n"));
		return {
			send: (data) => {
				this.vncReceived.push(data);
				if (stage === 0) say(new Uint8Array([1, 1]));
				else if (stage === 1) say(new Uint8Array([0, 0, 0, 0]));
				else if (stage === 2) {
					const name = new TextEncoder().encode("fake");
					const init = new Uint8Array(24 + name.length);
					const view = new DataView(init.buffer);
					view.setUint16(0, 1280);
					view.setUint16(2, 800);
					init.set([32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0], 4);
					view.setUint32(20, name.length);
					init.set(name, 24);
					say(init);
				}
				stage++;
			},
			close: () => closers.forEach((listener) => listener()),
			onMessage: (listener) => {
				toViewer = listener;
				for (const data of early.splice(0)) listener(data);
			},
			onClose: (listener) => void closers.add(listener),
		};
	}

	/** The disk as a save carries it: every file with its owner and mode. */
	#disk(): string {
		return JSON.stringify([...this.files]);
	}
	#restore(disk: string) {
		this.files.clear();
		this.users.clear();
		for (const [path, file] of JSON.parse(disk) as [string, FakeFile][]) {
			this.files.set(path, file);
			const home = /^\/home\/([^/]+)\//.exec(path)?.[1];
			if (home) this.users.add(home);
		}
	}

	async *exportWorkspace(id: string): AsyncIterable<Uint8Array> {
		this.calls.push(`export:${id}`);
		this.workspace = new TextEncoder().encode(this.#disk());
		yield this.workspace;
	}
	async importWorkspace(id: string, data: AsyncIterable<Uint8Array>) {
		this.calls.push(`import:${id}`);
		const parts: Uint8Array[] = [];
		for await (const part of data) parts.push(part);
		const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
		let offset = 0;
		for (const part of parts) {
			all.set(part, offset);
			offset += part.length;
		}
		this.workspace = all;
		if (all.length > 0) this.#restore(new TextDecoder().decode(all));
	}
	async snapshot(id: string, generation: number) {
		this.calls.push(`snapshot:${id}:${generation}`);
		const handle = { id: `snap-${generation}`, generation, createdAt: Date.now() };
		this.snapshots.push(handle);
		this.#snapshotDisks.set(handle.id, this.#disk());
		return handle;
	}
	readonly #snapshotDisks = new Map<string, string>();
	async restoreSnapshot(id: string, handle: SnapshotHandle) {
		this.calls.push(`restore-snapshot:${id}:${handle.generation}`);
		const disk = this.#snapshotDisks.get(handle.id);
		if (disk === undefined) throw new Error("no such snapshot");
		this.#restore(disk);
		this.running = true;
	}
	/** The browser requests the bridge would get, for tests to inspect. */
	readonly browserRequests: BrowserRequest[] = [];
	/**
	 * A browser whose state lives in the bot's Chrome profile on disk, as Chrome's does: its open tabs ("Current
	 * Session") and the sites it is signed in to (a password filled on a site's page signs in). A page opened on a site
	 * with no tab yet gets a new tab. Before anything is opened the page is a checkout (the payment tests' shop).
	 */
	async browser(
		_id: string,
		botUser: string,
		request: BrowserRequest,
		page?: { status: number; body: string },
	): Promise<BrowserResult> {
		this.browserRequests.push(request);
		this.addUser(botUser);
		const sessionPath = `${chromeProfileDir(botUser)}/Default/Current Session`;
		const session = JSON.parse(this.files.get(sessionPath)?.data ?? '{"tabs":[],"active":0,"signedIn":[]}') as {
			tabs: string[];
			active: number;
			signedIn: string[];
		};
		const save = () => this.files.set(sessionPath, { owner: botUser, mode: 0o600, data: JSON.stringify(session) });
		const current = () => session.tabs[session.active] ?? "https://shop.example/checkout";
		if (request.action === "navigate") {
			const origin = new URL(request.url).origin;
			const tab = request.newTab ? -1 : session.tabs.findIndex((url) => new URL(url).origin === origin);
			if (tab === -1) session.tabs.push(request.url);
			else session.tabs[tab] = request.url;
			session.active = tab === -1 ? session.tabs.length - 1 : tab;
			save();
		}
		if (request.action === "fill" && /password/i.test(request.ref)) {
			const origin = new URL(current()).origin;
			if (!session.signedIn.includes(origin)) session.signedIn.push(origin);
			save();
		}
		// Tabs: each tab's id is "t" and its place, the current one is the active one.
		const tabs = () =>
			session.tabs.map((tabUrl, index) => ({
				id: `t${index + 1}`,
				url: tabUrl,
				title: new URL(tabUrl).host,
				active: index === session.active,
			}));
		if (request.action === "tabs") return { tabs: tabs() };
		if (request.action === "tab") {
			const index = Number(request.id.replace(/^t/, "")) - 1;
			if (!session.tabs[index]) return { error: `No tab ${request.id}. Your tabs:`, tabs: tabs() };
			if (request.close) {
				session.tabs.splice(index, 1);
				session.active = Math.min(session.active, session.tabs.length - 1);
			} else session.active = index;
			save();
			if (request.close) return { tabs: tabs() };
		}
		const url = current();
		// Pointing: on the left half of the screen, the page's main button; on the right, nothing of the page.
		if (request.action === "point")
			return request.x > 0.5
				? { url, title: new URL(url).host, error: "That spot is not on the page in the bot's browser." }
				: {
						url,
						title: new URL(url).host,
						element: { ref: "7", role: "button", name: "Checkout", selector: "#checkout", text: "Checkout" },
					};
		// A tab video: started, then stopped into a small file in the bot's Videos folder.
		if (request.action === "record") {
			const since = this.#recording.get(botUser);
			if (!request.stop) {
				if (since === undefined) this.#recording.set(botUser, Date.now());
				return {
					url,
					title: new URL(url).host,
					recording: {
						active: true,
						startedAt: since ?? this.#recording.get(botUser)!,
						...(since !== undefined ? { note: "it was already recording" } : {}),
					},
				};
			}
			if (since === undefined) return { recording: { active: false, note: "Not recording." } };
			this.#recording.delete(botUser);
			const path = `/home/${botUser}/Videos/tab-${since}.mp4`;
			// Stands in for the video (the fake's files are text).
			const data = `fake video of ${url}`;
			this.files.set(path, { owner: botUser, mode: 0o644, data });
			return {
				recording: {
					active: false,
					path,
					seconds: Math.max(1, Math.round((Date.now() - since) / 1000)),
					bytes: data.length,
					data: btoa(data),
				},
			};
		}
		// The steps site: a page with named elements whose refs are new on every visit, as a real page's are.
		if (
			new URL(url).host === STEPS_SITE &&
			(request.action === "navigate" || request.action === "snapshot" || request.action === "act")
		) {
			if (request.action === "navigate" || !this.#stepsVisits.has(botUser))
				this.#stepsVisits.set(botUser, (this.#stepsVisits.get(botUser) ?? 0) + 100);
			const visit = this.#stepsVisits.get(botUser)!;
			const lines = STEPS_ELEMENTS.map((element, index) => `[${visit + index + 1}] ${element.role} "${element.name}"`);
			if (request.action === "act" && !/^(page|dialog)$/.test(request.ref)) {
				const index = Number(request.ref) - visit - 1;
				const element = STEPS_ELEMENTS[index];
				if (!element)
					return { url, title: "Steps", error: `No element ${request.ref} on the page now: look at the page again.` };
				this.stepsActs.push({
					do: request.do,
					name: element.name,
					...(request.text !== undefined ? { text: request.text } : {}),
				});
				return { url, title: "Steps", snapshot: "(The page did not change.)" };
			}
			return { url, title: "Steps", snapshot: `Page text:\nSteps example\n\nElements:\n${lines.join("\n")}` };
		}
		// A page that really loaded (through the home route): its own title.
		const loaded = page && /<title>([^<]*)<\/title>/i.exec(page.body)?.[1];
		if (loaded) {
			this.#loadedTitles.set(`${botUser} ${url}`, loaded);
			return { url, title: loaded };
		}
		// Read again (browser_navigate reads the page it opened), it keeps its title, as Chrome's tab does.
		const kept = request.action === "snapshot" ? this.#loadedTitles.get(`${botUser} ${url}`) : undefined;
		if (kept) return { url, title: kept };
		// A sign-in page, until its site is signed in: /login shows a password box, /verify a box for a code.
		const path = new URL(url).pathname;
		const signIn =
			request.action === "snapshot" && !session.signedIn.includes(new URL(url).origin)
				? path.endsWith("/login")
					? { signIn: "password" as const }
					: path.endsWith("/verify")
						? { signIn: "code" as const }
						: {}
				: {};
		if (request.action === "snapshot" || request.action === "tab")
			return {
				...signIn,
				url,
				title: new URL(url).host,
				snapshot: `Tabs: ${session.tabs.join(", ") || "none"}. Signed in to: ${session.signedIn.join(", ") || "nothing"}.`,
				...(request.action === "snapshot" && request.offset
					? { snapshot: `More of the page from ${request.offset}.` }
					: {}),
			};
		if (request.action === "wait")
			return { url, title: new URL(url).host, snapshot: `"${request.text ?? request.url ?? "load"}" is on the page.` };
		if (request.action === "evaluate")
			return { url, title: new URL(url).host, value: JSON.stringify(`evaluated: ${request.script}`) };
		// A 1x1 picture of the page.
		if (request.action === "screenshot")
			return {
				url,
				title: new URL(url).host,
				image: {
					mimeType: "image/png",
					data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
				},
			};
		if (request.action === "upload")
			return { url, title: new URL(url).host, snapshot: `Uploaded ${request.paths.join(", ")}.` };
		if (request.action === "downloads")
			return {
				url,
				title: new URL(url).host,
				downloads: [...this.files.keys()].filter((path) => path.startsWith(`/home/${botUser}/Downloads/`)),
			};
		// A click or hover lands on the element's centre; the ref stands in for where that is on the screen.
		const pointer =
			request.action === "act" && (/click$/.test(request.do) || request.do === "hover")
				? { pointer: { x: Number(request.ref) || 0, y: 100 } }
				: {};
		return { url, title: url === "https://shop.example/checkout" ? "Checkout" : new URL(url).host, ...pointer };
	}

	async runSetup(id: string, script: string) {
		this.calls.push(`setup:${id}:${script.length}`);
		return { code: 0, output: "" };
	}
}
