// The computer/docker provider (spec section 7, self-hosting): the computer runs as a container the computer
// supervisor (infra/bots/src/supervisor/) starts from the computer image on the same machine, and its bridge is
// reached through the supervisor, behind the supervisor's token and the bridge's own. Disk only, as the Worker's
// Cloudflare containers were: a computer that sleeps is removed and starts again from its image and the last save.
// Chosen with BOTS_COMPUTER_PROVIDER=docker.
import { WebSocket } from "ws";
import { type BridgeSocket, BridgedComputerProvider } from "../../../computers/bridged.ts";
import type { CapabilityUrl, SnapshotHandle } from "@knightcode/bots-core/computers";

/** The image pulls nothing at start, but its desktop and Chrome take a while on a small machine. */
const READY_TIMEOUT_MS = 120_000;

export interface DockerOptions {
	/** The supervisor's URL on the server's own network (`http://supervisor:8090`). */
	supervisorUrl: string;
	supervisorToken: string;
	/** This provider's computer. */
	computer: string;
	/** The token the bridge accepts, stored with the computer and handed to the container at start. */
	bridgeToken(): Promise<string>;
	screenUrl(botId: string, mode: "view" | "control"): Promise<CapabilityUrl>;
	/** Environment for the bridge, read at each start: the owner's time zone, language, proxy settings. */
	env?(): Promise<Record<string, string>>;
}

export class DockerComputerProvider extends BridgedComputerProvider {
	readonly #options: DockerOptions;

	constructor(options: DockerOptions) {
		super(options.screenUrl);
		this.#options = options;
	}

	#url(path: string): string {
		return `${this.#options.supervisorUrl}/computers/${encodeURIComponent(this.#options.computer)}${path}`;
	}

	#supervisor(path: string, init: RequestInit = {}): Promise<Response> {
		const headers = new Headers(init.headers);
		headers.set("authorization", `Bearer ${this.#options.supervisorToken}`);
		return fetch(this.#url(path), { ...init, headers });
	}

	async bridge(path: string, init: RequestInit = {}): Promise<Response> {
		const headers = new Headers(init.headers);
		headers.set("x-bridge-token", await this.#options.bridgeToken());
		return this.#supervisor(`/bridge${path}`, { ...init, headers });
	}

	async bridgeSocket(path: string): Promise<BridgeSocket> {
		return new WebSocket(this.#url(`/bridge${path}`).replace(/^http/, "ws"), {
			headers: {
				authorization: `Bearer ${this.#options.supervisorToken}`,
				"x-bridge-token": await this.#options.bridgeToken(),
			},
		}) as unknown as BridgeSocket;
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

	async provision(_id: string): Promise<void> {
		const env = { ...(await this.#options.env?.()), BRIDGE_TOKEN: await this.#options.bridgeToken() };
		const started = await this.#supervisor("", { method: "PUT", body: JSON.stringify({ env }) });
		if (!started.ok) throw new Error(`the computer did not start: ${await started.text()}`);
		await this.#ready();
	}

	async reconnect(_id: string): Promise<boolean> {
		const answer = await this.#supervisor("");
		if (!answer.ok) throw new Error(`the computer supervisor is unavailable (${answer.status})`);
		if (!((await answer.json()) as { running: boolean }).running) return false;
		// A health failure is not a lost disk: leave its leases and reservation intact for a retry.
		if (!(await this.bridge("/health")).ok) throw new Error("the computer bridge is unavailable");
		return true;
	}

	async stop(_id: string): Promise<void> {
		const answer = await this.#supervisor("", { method: "DELETE" });
		if (!answer.ok) throw new Error(`the computer did not stop: ${await answer.text()}`);
	}

	async destroy(id: string): Promise<void> {
		await this.stop(id);
	}

	// ponytail: no Docker snapshots (a commit per save fills the disk with images); a wake restores the save's archive.
	snapshot(_id: string, _generation: number): Promise<SnapshotHandle> {
		return Promise.reject(new Error("Docker computers keep no snapshots"));
	}

	restoreSnapshot(_id: string, _handle: SnapshotHandle): Promise<void> {
		return Promise.reject(new Error("Docker computers keep no snapshots"));
	}
}
