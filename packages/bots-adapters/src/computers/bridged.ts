// What every real computer shares: the bridge (apps/bots/computer/bridge/server.ts) on one port inside the machine,
// behind the token the computer issued. It runs knightcode-env as each bot's OS user, drives each bot's Chrome and
// desktop, exports and imports the workspace, and runs the setup script. A provider only says how the machine starts,
// sleeps and stops, how to reach that port, and how to open a WebSocket to it (with the headers the machine needs).
// Copied from the Worker's computer/bridged.ts; its edge changed from Workers' `fetch` upgrade to a socket the provider
// opens, and screens' VNC socket arrives with screens.
import { type Transport, webSocketTransport } from "@knightcode/env";
import type {
	BrowserRequest,
	BrowserResult,
	CapabilityUrl,
	ComputerProvider,
	DesktopRequest,
	DesktopResult,
	SnapshotHandle,
} from "@knightcode/bots-core/computers";

export const BRIDGE_PORT = 8080;

/** A WebSocket as `@knightcode/env` reads one (`ws`'s and the browser's both are). */
export type BridgeSocket = Parameters<typeof webSocketTransport>[0];

export abstract class BridgedComputerProvider implements ComputerProvider {
	/** Issues the screen URL for a bot (the computer's capability check). */
	readonly #screenUrl: (botId: string, mode: "view" | "control") => Promise<CapabilityUrl>;

	constructor(screenUrl: (botId: string, mode: "view" | "control") => Promise<CapabilityUrl>) {
		this.#screenUrl = screenUrl;
	}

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

	screen(_id: string, botId: string, mode: "view" | "control"): Promise<CapabilityUrl> {
		return this.#screenUrl(botId, mode);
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
