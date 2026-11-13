// The computer on Cloudflare Containers (spec section 7): the computer object's own container (one per user, 2 vCPU,
// 6 GiB, 16 GB, set in wrangler.jsonc), reached through the bridge on one container port. Every bridge request
// carries the token the container was started with. Disk only: a container that sleeps starts again from its image
// and the last save. Chosen with BOTS_COMPUTER_PROVIDER=cloudflare; E2B is the default (e2b.ts).
import { BRIDGE_PORT, BridgedComputerProvider } from "./bridged.ts";
import type { CapabilityUrl, SnapshotHandle } from "./provider.ts";

export { BRIDGE_PORT };
/** The object's five-minute billing alarm and ten-minute idle save must run before the platform's safety stop. */
export const CONTAINER_INACTIVITY_MS = 15 * 60_000;
const READY_TIMEOUT_MS = 90_000;

export interface CloudflareOptions {
	/** Shared with the bridge at start; the bridge refuses requests without it. */
	bridgeToken: string;
	/** Issues the screen URL for a bot (the computer object's capability check). */
	screenUrl(botId: string, mode: "view" | "control"): Promise<CapabilityUrl>;
	/** Extra environment for the container, read at each start: the owner's time zone, language, proxy settings. */
	env?: () => Record<string, string>;
}

export class CloudflareComputerProvider extends BridgedComputerProvider {
	readonly #container: Container;
	readonly #options: CloudflareOptions;

	constructor(container: Container, options: CloudflareOptions) {
		super(options.screenUrl);
		this.#container = container;
		this.#options = options;
	}

	bridge(path: string, init: RequestInit = {}): Promise<Response> {
		const headers = new Headers(init.headers);
		headers.set("x-bridge-token", this.#options.bridgeToken);
		return this.#container.getTcpPort(BRIDGE_PORT).fetch(`http://computer${path}`, { ...init, headers });
	}

	async #ready(): Promise<void> {
		const deadline = Date.now() + READY_TIMEOUT_MS;
		for (;;) {
			try {
				if ((await this.bridge("/health")).ok) return;
			} catch {
				// Not listening yet.
			}
			if (Date.now() > deadline) throw new Error("the computer did not start");
			await new Promise((resolve) => setTimeout(resolve, 500));
		}
	}

	#env() {
		return { BRIDGE_TOKEN: this.#options.bridgeToken, ...this.#options.env?.() };
	}

	async provision(_id: string): Promise<void> {
		if (!this.#container.running) this.#container.start({ enableInternet: true, env: this.#env() });
		await this.#container.setInactivityTimeout(CONTAINER_INACTIVITY_MS);
		await this.#ready();
	}

	async reconnect(_id: string): Promise<boolean> {
		if (!this.#container.running) return false;
		await this.#container.setInactivityTimeout(CONTAINER_INACTIVITY_MS);
		// A health failure is not a lost disk: leave its leases and reservation intact for a retry.
		if (!(await this.bridge("/health")).ok) throw new Error("the computer bridge is unavailable");
		return true;
	}

	async stop(_id: string): Promise<void> {
		if (this.#container.running) await this.#container.destroy();
	}

	async destroy(id: string): Promise<void> {
		await this.stop(id);
	}

	async snapshot(_id: string, generation: number): Promise<SnapshotHandle> {
		const snapshot = await this.#container.snapshotContainer({ name: `generation-${generation}` });
		return { id: snapshot.id, generation, createdAt: Date.now() };
	}

	async restoreSnapshot(_id: string, handle: SnapshotHandle): Promise<void> {
		if (this.#container.running) await this.#container.destroy();
		this.#container.start({ enableInternet: true, env: this.#env(), containerSnapshot: { id: handle.id } });
		await this.#container.setInactivityTimeout(CONTAINER_INACTIVITY_MS);
		await this.#ready();
	}
}
