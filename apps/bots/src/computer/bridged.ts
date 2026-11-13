// What every real computer shares: the bridge (computer/bridge/server.ts) on one port inside the machine, behind the
// token the computer object issued. It runs knightcode-env as each bot's OS user, carries each bot's VNC display,
// drives each bot's Chrome and desktop, exports and imports the workspace, and runs the setup script. A provider only
// says how the machine starts, sleeps and stops, and how to reach that port.
import { webSocketTransport } from "@knightcode/env";
import type { Transport } from "@knightcode/env";
import type { BrowserRequest, BrowserResult, DesktopRequest, DesktopResult } from "./browser-tools.ts";
import type { CapabilityUrl, ComputerProvider, SnapshotHandle } from "./provider.ts";

export const BRIDGE_PORT = 8080;

async function* chunks(body: ReadableStream<Uint8Array> | null): AsyncIterable<Uint8Array> {
	if (!body) return;
	const reader = body.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return;
		yield value;
	}
}

const toStream = (source: AsyncIterable<Uint8Array>) => {
	const iterator = source[Symbol.asyncIterator]();
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			const next = await iterator.next();
			if (next.done) controller.close();
			else controller.enqueue(next.value);
		},
	});
};

export abstract class BridgedComputerProvider implements ComputerProvider {
	/** Issues the screen URL for a bot (the computer object's capability check). */
	readonly #screenUrl: (botId: string, mode: "view" | "control") => Promise<CapabilityUrl>;

	constructor(screenUrl: (botId: string, mode: "view" | "control") => Promise<CapabilityUrl>) {
		this.#screenUrl = screenUrl;
	}

	/** A request to the bridge; `path` includes any query. Implementations add the bridge token. */
	abstract bridge(path: string, init?: RequestInit): Promise<Response>;
	abstract provision(id: string): Promise<void>;
	abstract reconnect(id: string): Promise<boolean>;
	abstract stop(id: string): Promise<void>;
	abstract destroy(id: string): Promise<void>;
	abstract snapshot(id: string, generation: number): Promise<SnapshotHandle>;
	abstract restoreSnapshot(id: string, handle: SnapshotHandle): Promise<void>;

	async transport(_id: string, botUser: string): Promise<Transport> {
		const response = await this.bridge(`/env?user=${encodeURIComponent(botUser)}`, { headers: { upgrade: "websocket" } });
		const socket = response.webSocket;
		if (!socket) throw new Error(`the computer refused the shell (${response.status})`);
		socket.accept();
		return webSocketTransport(socket as unknown as Parameters<typeof webSocketTransport>[0]);
	}

	screen(_id: string, botId: string, mode: "view" | "control"): Promise<CapabilityUrl> {
		return this.#screenUrl(botId, mode);
	}

	async vnc(_id: string, botUser: string): Promise<WebSocket | undefined> {
		return (await this.bridge(`/vnc?user=${encodeURIComponent(botUser)}`, { headers: { upgrade: "websocket" } })).webSocket ?? undefined;
	}

	async *exportWorkspace(_id: string): AsyncIterable<Uint8Array> {
		// The bridge closes every Chrome first, so profiles are consistent on disk.
		const response = await this.bridge("/export", { method: "POST" });
		if (!response.ok) throw new Error(`export failed (${response.status})`);
		yield* chunks(response.body);
	}

	async importWorkspace(_id: string, data: AsyncIterable<Uint8Array>): Promise<void> {
		const response = await this.bridge("/import", { method: "POST", body: toStream(data) });
		if (!response.ok) throw new Error(`import failed (${response.status}): ${await response.text()}`);
	}

	async browser(_id: string, botUser: string, request: BrowserRequest): Promise<BrowserResult> {
		const response = await this.bridge(`/browser?user=${encodeURIComponent(botUser)}`, { method: "POST", body: JSON.stringify(request) });
		return (await response.json()) as BrowserResult;
	}

	async desktop(_id: string, botUser: string, request: DesktopRequest): Promise<DesktopResult> {
		const response = await this.bridge(`/desktop?user=${encodeURIComponent(botUser)}`, { method: "POST", body: JSON.stringify(request) });
		return (await response.json()) as DesktopResult;
	}

	async runSetup(_id: string, script: string): Promise<{ code: number; output: string }> {
		const response = await this.bridge("/setup", { method: "POST", body: script });
		if (!response.ok) throw new Error(`setup failed to start (${response.status})`);
		return (await response.json()) as { code: number; output: string };
	}
}
