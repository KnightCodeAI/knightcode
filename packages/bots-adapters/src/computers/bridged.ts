// What every real computer shares: the bridge (apps/bots/computer/bridge/server.ts) on one port inside the machine,
// behind the token the computer issued. It runs knightcode-env as each bot's OS user, drives each bot's Chrome and
// desktop, exports and imports the workspace, and runs the setup script. A provider only says how the machine starts,
// sleeps and stops, how to reach that port, and how to open a WebSocket to it (with the headers the machine needs).
// Copied from the Worker's computer/bridged.ts; its edge changed from Workers' `fetch` upgrade to a socket the provider
// opens, screen URLs are issued by the computers' screens, and VNC is a channel over the bridge's socket.
import { type Transport, webSocketTransport } from "@knightcode/env";
import type {
	BrowserRequest,
	BrowserResult,
	ComputerProvider,
	DesktopRequest,
	DesktopResult,
	SnapshotHandle,
	VncChannel,
} from "@knightcode/bots-core/computers";

export const BRIDGE_PORT = 8080;

/** A WebSocket as `@knightcode/env` reads one (`ws`'s and the browser's both are). */
export type BridgeSocket = Parameters<typeof webSocketTransport>[0];

export abstract class BridgedComputerProvider implements ComputerProvider {
	/** A request to the bridge; `path` includes any query. Implementations add the bridge token. */
	abstract bridge(path: string, init?: RequestInit): Promise<Response>;
	/** A WebSocket to the bridge at `path`, with the same headers as `bridge`. */
	abstract bridgeSocket(path: string): Promise<BridgeSocket>;
	abstract provision(id: string): Promise<void>;
	abstract reconnect(id: string): Promise<boolean>;
	abstract stop(id: string): Promise<void>;
	abstract destroy(id: string): Promise<void>;
	abstract snapshot(id: string, generation: number): Promise<SnapshotHandle>;
	abstract restoreSnapshot(id: string, handle: SnapshotHandle): Promise<void>;

	async transport(_id: string, botUser: string): Promise<Transport> {
		return webSocketTransport(await this.bridgeSocket(`/env?user=${encodeURIComponent(botUser)}`));
	}

	/** The bridge relays the socket to the bot's x11vnc; resolves once it is open, undefined when it was refused. */
	async vnc(_id: string, botUser: string): Promise<VncChannel | undefined> {
		const socket = await this.bridgeSocket(`/vnc?user=${encodeURIComponent(botUser)}`);
		socket.binaryType = "arraybuffer";
		const opened = await new Promise<boolean>((resolve) => {
			socket.addEventListener("open", () => resolve(true));
			socket.addEventListener("error", () => resolve(false));
			socket.addEventListener("close", () => resolve(false));
		});
		if (!opened) return undefined;
		// The display greets as soon as it is reached, before the screen listens: those bytes wait for it.
		let listener: ((data: Uint8Array) => void) | undefined;
		const early: Uint8Array[] = [];
		socket.addEventListener("message", (event) => {
			const data = event.data;
			const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data instanceof Uint8Array ? data : undefined;
			if (!bytes) return;
			if (listener) listener(bytes);
			else early.push(bytes);
		});
		return {
			send: (data) => socket.send(data),
			close: () => socket.close(1000, "viewer left"),
			onMessage: (next) => {
				listener = next;
				for (const bytes of early.splice(0)) next(bytes);
			},
			onClose: (listener) => {
				socket.addEventListener("close", () => listener());
				socket.addEventListener("error", () => listener());
			},
		};
	}

	async screenModule(_id: string, path: string): Promise<{ body: ArrayBuffer; type: string } | undefined> {
		const response = await this.bridge(`/screen/${path}`);
		if (!response.ok) return undefined;
		return {
			body: await response.arrayBuffer(),
			type: response.headers.get("content-type") ?? "text/javascript; charset=utf-8",
		};
	}

	async *exportWorkspace(_id: string): AsyncIterable<Uint8Array> {
		// The bridge closes every Chrome first, so profiles are consistent on disk.
		const response = await this.bridge("/export", { method: "POST" });
		if (!response.ok) throw new Error(`export failed (${response.status})`);
		yield* chunks(response.body);
	}

	async importWorkspace(_id: string, data: AsyncIterable<Uint8Array>): Promise<void> {
		const response = await this.bridge("/import", {
			method: "POST",
			body: toStream(data),
			duplex: "half",
		} as RequestInit);
		if (!response.ok) throw new Error(`import failed (${response.status}): ${await response.text()}`);
	}

	async browser(_id: string, botUser: string, request: BrowserRequest): Promise<BrowserResult> {
		const response = await this.bridge(`/browser?user=${encodeURIComponent(botUser)}`, {
			method: "POST",
			body: JSON.stringify(request),
		});
		return (await response.json()) as BrowserResult;
	}

	async desktop(_id: string, botUser: string, request: DesktopRequest): Promise<DesktopResult> {
		const response = await this.bridge(`/desktop?user=${encodeURIComponent(botUser)}`, {
			method: "POST",
			body: JSON.stringify(request),
		});
		return (await response.json()) as DesktopResult;
	}

	async runSetup(_id: string, script: string): Promise<{ code: number; output: string }> {
		const response = await this.bridge("/setup", { method: "POST", body: script });
		if (!response.ok) throw new Error(`setup failed to start (${response.status})`);
		return (await response.json()) as { code: number; output: string };
	}
}

async function* chunks(body: ReadableStream<Uint8Array> | null): AsyncIterable<Uint8Array> {
	if (!body) return;
	const reader = body.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return;
		yield value;
	}
}

function toStream(source: AsyncIterable<Uint8Array>): ReadableStream<Uint8Array> {
	const iterator = source[Symbol.asyncIterator]();
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			const next = await iterator.next();
			if (next.done) controller.close();
			else controller.enqueue(next.value);
		},
	});
}
