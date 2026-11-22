// The provider layer (spec section 7): everything the computer needs from whatever runs the machine (E2B, or Docker on
// the host). Copied from the Worker's computer/provider.ts; three changes: what the computer object asked with
// `instanceof E2BComputerProvider` (a machine that pauses with its memory, and waking it, the screen's modules) are
// members here, a screen's VNC stream is a small channel rather than a Workers socket, and screen URLs are issued by
// the computers' screens, not the provider. The in-memory fake is bots-adapters' (testing).
import type { Transport } from "@knightcode/env";
import type { BrowserRequest, BrowserResult, DesktopRequest, DesktopResult } from "./browser-tools.ts";

/** A short-lived, revocable URL for one bot's screen. */
export interface CapabilityUrl {
	url: string;
	expiresAt: number;
}

/** A byte stream to one bot's VNC display: the screen's frames, both ways. */
export interface VncChannel {
	send(data: Uint8Array): void;
	close(): void;
	onMessage(listener: (data: Uint8Array) => void): void;
	onClose(listener: () => void): void;
}

/** A container snapshot, tagged with the save generation it was taken after. */
export interface SnapshotHandle {
	id: string;
	generation: number;
	createdAt: number;
}

export interface ComputerProvider {
	/** True when a sleeping machine keeps its memory (E2B's pause), so sleeping needs no save first. */
	readonly keepsMemory?: boolean;
	/** Wakes a sleeping machine that kept its memory; false when there is none any more. */
	resume?(id: string): Promise<boolean>;
	provision(id: string): Promise<void>;
	/** True when the computer is still running and answering. */
	reconnect(id: string): Promise<boolean>;
	/**
	 * Moves a deadline the provider stops the machine at however busy it is (E2B's sandbox timeout); the computer
	 * calls it at every alarm while awake. False when the machine is no longer running.
	 */
	keepAlive?(id: string): Promise<boolean>;
	stop(id: string): Promise<void>;
	destroy(id: string): Promise<void>;
	/** A knightcode-env connection running as `botUser`. */
	transport(id: string, botUser: string): Promise<Transport>;
	/** A stream to `botUser`'s VNC display; undefined when it cannot be opened. */
	vnc?(id: string, botUser: string): Promise<VncChannel | undefined>;
	/** One of noVNC's modules as the machine serves it (`path` already checked with `isScreenModule`). */
	screenModule?(id: string, path: string): Promise<{ body: ArrayBuffer; type: string } | undefined>;
	/** The workspace (home directories, saves excluded) as a tar stream, after browsers are quiesced. */
	exportWorkspace(id: string): AsyncIterable<Uint8Array>;
	importWorkspace(id: string, data: AsyncIterable<Uint8Array>): Promise<void>;
	snapshot(id: string, generation: number): Promise<SnapshotHandle>;
	restoreSnapshot(id: string, handle: SnapshotHandle): Promise<void>;
	/** Drives `botUser`'s Chrome; `page`: the page already loaded over the home route. */
	browser?(
		id: string,
		botUser: string,
		request: BrowserRequest,
		page?: { status: number; body: string },
	): Promise<BrowserResult>;
	/** Screenshots and input on `botUser`'s display. */
	desktop?(id: string, botUser: string, request: DesktopRequest): Promise<DesktopResult>;
	/** Runs the owner's setup script as root; resolves with its exit code and the tail of its output. */
	runSetup?(id: string, script: string): Promise<{ code: number; output: string }>;
}

/** The OS user a bot's shell and Chrome run as: stable, distinct per bot, a valid Linux user name. */
export async function botUserFor(botId: string): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(botId)));
	return `bot_${[...digest.slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** Where a bot user's Chrome profile lives; its home is mode 700, so no other bot user can read it. */
export const chromeProfileDir = (botUser: string) => `/home/${botUser}/.config/chromium`;
export const SHARED_DIR = "/home/shared";
