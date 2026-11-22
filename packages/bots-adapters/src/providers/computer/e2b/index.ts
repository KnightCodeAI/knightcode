// The computer/e2b provider (spec section 7, the default): one sandbox per computer, from the knightcode-computer
// template (apps/bots/computer/e2b), with the bridge already running in it. Sleeping pauses the sandbox with its
// memory, so a woken computer has every window, tab and process exactly as it was, in about a second. The sandbox only
// takes traffic carrying its traffic token, and the bridge only requests carrying the computer's token, which the first
// request after start hands it (the template's bridge starts before any sandbox exists, without one). Copied from the
// Worker's computer/e2b.ts; its edges changed: the sandbox handle is stored by the caller (async, cached here for one
// step), and the bridge's WebSocket is `ws`'s, which can send the tokens as headers.
import { WebSocket } from "ws";
import { BRIDGE_PORT, type BridgeSocket, BridgedComputerProvider } from "../../../computers/bridged.ts";
import type { CapabilityUrl, SnapshotHandle } from "@knightcode/bots-core/computers";

/**
 * E2B pauses a sandbox at a fixed deadline, which work inside it does not move. The computer object's alarm moves it at
 * least every five minutes while the computer is awake, so this is only the backstop for a computer the object lost
 * track of: it stops paying within ten minutes.
 */
const SANDBOX_TIMEOUT_S = 10 * 60;
/** How often long work (a setup script, a save, a restore) moves the deadline while it runs. */
const KEEP_AWAKE_MS = 60_000;
const READY_TIMEOUT_MS = 60_000;
/** How long a reconnect that found the sandbox running stands for the next ones. */
const RECHECK_MS = 30_000;

/** The sandbox this computer is, as the computer object stores it. */
export interface E2BHandle {
	sandboxId: string;
	domain?: string;
	trafficToken?: string;
}

export interface E2BOptions {
	apiKey: string | undefined;
	template: string;
	apiUrl?: string;
	/** The token the bridge accepts, stored with the computer. */
	bridgeToken(): Promise<string>;
	screenUrl(botId: string, mode: "view" | "control"): Promise<CapabilityUrl>;
	/** Environment for the bridge, read at each start: the owner's time zone, language, proxy settings. */
	env?(): Promise<Record<string, string>>;
	/** The stored handle (the computer's `e2b_sandbox` value). */
	load(): Promise<E2BHandle | undefined>;
	save(handle: E2BHandle | undefined): Promise<void>;
}

type Sandbox = { sandboxID: string; domain?: string | null; trafficAccessToken?: string | null; state?: string };

export class E2BComputerProvider extends BridgedComputerProvider {
	/** A paused sandbox keeps its memory, so sleeping needs no save first. */
	readonly keepsMemory = true;
	readonly #options: E2BOptions;
	/** The handle as last loaded or saved; one load per provider (each is made for one computer and one step). */
	#cached: { handle: E2BHandle | undefined } | undefined;

	constructor(options: E2BOptions) {
		super(options.screenUrl);
		this.#options = options;
	}

	async #load(): Promise<E2BHandle | undefined> {
		this.#cached ??= { handle: await this.#options.load() };
		return this.#cached.handle;
	}

	async #store(handle: E2BHandle | undefined): Promise<void> {
		this.#cached = { handle };
		await this.#options.save(handle);
	}

	async #api(path: string, init: RequestInit = {}): Promise<Response> {
		if (!this.#options.apiKey) throw new Error("The computer is not configured (E2B_API_KEY is not set).");
		const headers = new Headers(init.headers);
		headers.set("x-api-key", this.#options.apiKey);
		if (init.body) headers.set("content-type", "application/json");
		return fetch(`${this.#options.apiUrl ?? "https://api.e2b.app"}${path}`, { ...init, headers });
	}

	async #handle(): Promise<E2BHandle> {
		const handle = await this.#load();
		if (!handle) throw new Error("the computer is not running");
		return handle;
	}

	async #headers(handle: E2BHandle): Promise<Record<string, string>> {
		return {
			"x-bridge-token": await this.#options.bridgeToken(),
			...(handle.trafficToken ? { "e2b-traffic-access-token": handle.trafficToken } : {}),
		};
	}

	async bridge(path: string, init: RequestInit = {}): Promise<Response> {
		const handle = await this.#handle();
		const headers = new Headers(init.headers);
		for (const [name, value] of Object.entries(await this.#headers(handle))) headers.set(name, value);
		return fetch(`https://${BRIDGE_PORT}-${handle.sandboxId}.${handle.domain ?? "e2b.app"}${path}`, {
			...init,
			headers,
		});
	}

	async bridgeSocket(path: string): Promise<BridgeSocket> {
		const handle = await this.#handle();
		return new WebSocket(`wss://${BRIDGE_PORT}-${handle.sandboxId}.${handle.domain ?? "e2b.app"}${path}`, {
			headers: await this.#headers(handle),
		}) as unknown as BridgeSocket;
	}

	#adopt(sandbox: Sandbox): Promise<void> {
		return this.#store({
			sandboxId: sandbox.sandboxID,
			...(sandbox.domain ? { domain: sandbox.domain } : {}),
			...(sandbox.trafficAccessToken ? { trafficToken: sandbox.trafficAccessToken } : {}),
		});
	}

	/** Forgets a sandbox E2B no longer has, unless a newer one (Update's rebuild, say) was stored meanwhile. */
	async #forget(sandboxId: string): Promise<void> {
		this.#cached = undefined;
		if ((await this.#load())?.sandboxId === sandboxId) await this.#store(undefined);
	}

	/** The sandbox's state as E2B reports it; "gone" (and forgotten) when E2B no longer has it. */
	async #stateOf(sandboxId: string): Promise<string> {
		const info = await this.#api(`/sandboxes/${sandboxId}`);
		if (info.status === 404) {
			await this.#forget(sandboxId);
			return "gone";
		}
		if (!info.ok) throw new Error(`the computer is unavailable (${info.status})`);
		return ((await info.json()) as Sandbox).state ?? "unknown";
	}

	/** Waits for the bridge, then hands it this computer's token and environment (idempotent after a resume). */
	async #ready(): Promise<void> {
		const deadline = Date.now() + READY_TIMEOUT_MS;
		for (;;) {
			try {
				if ((await this.bridge("/health")).ok) break;
			} catch {
				// Not listening yet.
			}
			if (Date.now() > deadline) throw new Error("the computer did not start");
			await new Promise((resolve) => setTimeout(resolve, 500));
		}
		const response = await this.bridge("/bootstrap", {
			method: "POST",
			body: JSON.stringify({ env: (await this.#options.env?.()) ?? {} }),
		});
		if (!response.ok) throw new Error(`the computer refused its token (${response.status})`);
	}

	/** Wakes the stored sandbox with its memory; false when there is none any more. */
	async resume(_id: string): Promise<boolean> {
		const handle = await this.#load();
		if (!handle) return false;
		const response = await this.#api(`/v2/sandboxes/${handle.sandboxId}/connect`, {
			method: "POST",
			body: JSON.stringify({ timeout: SANDBOX_TIMEOUT_S }),
		});
		if (response.status === 404) {
			await this.#forget(handle.sandboxId);
			return false;
		}
		if (!response.ok)
			throw new Error(`the computer did not wake (${response.status}): ${(await response.text()).slice(0, 200)}`);
		await this.#adopt((await response.json()) as Sandbox);
		await this.#ready();
		return true;
	}

	/** A new sandbox from the template (the object restores the last save into it). */
	async provision(id: string): Promise<void> {
		const response = await this.#api("/v2/sandboxes", {
			method: "POST",
			body: JSON.stringify({
				templateID: this.#options.template,
				timeout: SANDBOX_TIMEOUT_S,
				autoPause: true,
				allow_internet_access: true,
				network: { allowPublicTraffic: false },
				metadata: { account: id },
			}),
		});
		if (!response.ok)
			throw new Error(`the computer did not start (${response.status}): ${(await response.text()).slice(0, 200)}`);
		const sandbox = (await response.json()) as Sandbox;
		await this.#adopt(sandbox);
		try {
			await this.#ready();
		} catch (error) {
			// A machine that never came up is removed, not kept: left stored, the next wake would resume it as if the
			// workspace had been put back into it, and left running it is paid for with nothing using it.
			await this.#api(`/sandboxes/${sandbox.sandboxID}`, { method: "DELETE" }).then(
				(removed) =>
					removed.ok ||
					removed.status === 404 ||
					console.error("e2b: a failed start's sandbox was not removed", sandbox.sandboxID, removed.status),
				(failure: unknown) =>
					console.error("e2b: a failed start's sandbox was not removed", sandbox.sandboxID, failure),
			);
			await this.#forget(sandbox.sandboxID);
			throw error;
		}
	}

	/**
	 * Moves the sandbox's deadline a full timeout ahead. False when the sandbox is no longer running (E2B paused it at
	 * its deadline or at the plan's lifetime, or it is gone); a failed request for a running sandbox throws.
	 */
	async keepAlive(_id: string): Promise<boolean> {
		const handle = await this.#load();
		if (!handle) return false;
		if ((await this.#stateOf(handle.sandboxId)) !== "running") return false;
		const response = await this.#api(`/sandboxes/${handle.sandboxId}/timeout`, {
			method: "POST",
			body: JSON.stringify({ timeout: SANDBOX_TIMEOUT_S }),
		});
		if (response.ok) return true;
		// It may have paused between the two calls.
		if ((await this.#stateOf(handle.sandboxId)) !== "running") return false;
		throw new Error(`the computer's deadline was not moved (${response.status})`);
	}

	async reconnect(id: string): Promise<boolean> {
		const handle = await this.#load();
		if (!handle) return false;
		// Every screen and run checks first; one check covers the next half minute (each costs three round trips).
		if (this.#checked?.sandboxId === handle.sandboxId && Date.now() - this.#checked.at < RECHECK_MS) return true;
		if (!(await this.keepAlive(id))) return false;
		// A health failure is not a lost machine: leave its leases and reservation intact for a retry.
		if (!(await this.bridge("/health")).ok) throw new Error("the computer bridge is unavailable");
		this.#checked = { sandboxId: handle.sandboxId, at: Date.now() };
		return true;
	}

	/** The sandbox the last reconnect found running, and when. */
	#checked: { sandboxId: string; at: number } | undefined;

	/** Moves the deadline every minute until `work` settles. */
	async #whileAwake<T>(id: string, work: Promise<T>): Promise<T> {
		const stop = this.#keepAwake(id);
		try {
			return await work;
		} finally {
			stop();
		}
	}

	#keepAwake(id: string): () => void {
		// A missed move is retried a minute later; the work itself fails if the sandbox pauses anyway.
		const timer = setInterval(() => void this.keepAlive(id).catch(() => undefined), KEEP_AWAKE_MS);
		return () => clearInterval(timer);
	}

	override importWorkspace(id: string, data: AsyncIterable<Uint8Array>): Promise<void> {
		return this.#whileAwake(id, super.importWorkspace(id, data));
	}

	override runSetup(id: string, script: string): Promise<{ code: number; output: string }> {
		return this.#whileAwake(id, super.runSetup(id, script));
	}

	override async *exportWorkspace(id: string): AsyncIterable<Uint8Array> {
		const stop = this.#keepAwake(id);
		try {
			yield* super.exportWorkspace(id);
		} finally {
			stop();
		}
	}

	/** Pauses with memory; the next wake resumes it. */
	async stop(_id: string): Promise<void> {
		this.#checked = undefined;
		const handle = await this.#load();
		if (!handle) return;
		const response = await this.#api(`/sandboxes/${handle.sandboxId}/pause`, {
			method: "POST",
			body: JSON.stringify({ memory: true }),
		});
		if (response.status === 404) await this.#forget(handle.sandboxId);
		// 409: already paused.
		else if (!response.ok && response.status !== 409)
			throw new Error(`the computer did not pause (${response.status})`);
	}

	async destroy(_id: string): Promise<void> {
		const handle = await this.#load();
		if (!handle) return;
		const response = await this.#api(`/sandboxes/${handle.sandboxId}`, { method: "DELETE" });
		if (!response.ok && response.status !== 404) throw new Error(`the computer was not removed (${response.status})`);
		await this.#forget(handle.sandboxId);
	}

	async snapshot(): Promise<SnapshotHandle> {
		throw new Error("a paused E2B sandbox is its own snapshot");
	}

	async restoreSnapshot(): Promise<void> {
		throw new Error("a paused E2B sandbox is its own snapshot");
	}
}
