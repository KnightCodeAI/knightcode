// The live sockets of one bots-api process, fed by the fanout. A socket subscribes to topics (its account, the bots
// it watches); when a signal arrives on a topic, each subscribed socket's handler is told and reads what changed
// (the bot's newest frames, an account event) through Postgres, so a socket on one process sees work done on another.
import { type Fanout, type Signal } from "@knightcode/bots-db";

/** One connected socket's side of the hub. */
export interface HubSocket {
	/** Called for each signal on a topic this socket subscribed to. */
	signal(signal: Signal): void;
	/** Called after the fanout reconnected: signals were missed, so the socket re-reads what it shows. */
	resync(): void;
}

/** Topic subscriptions by socket, sharing one fanout subscription per topic. */
export class SocketHub {
	readonly #fanout: Fanout;
	readonly #topics = new Map<string, { sockets: Set<HubSocket>; unsubscribe: () => void }>();
	readonly #sockets = new Map<HubSocket, Set<string>>();
	readonly #stopResync: () => void;

	constructor(fanout: Fanout) {
		this.#fanout = fanout;
		this.#stopResync = fanout.onReconnect(() => {
			for (const socket of this.#sockets.keys()) socket.resync();
		});
	}

	/** Subscribes `socket` to `topic`. */
	join(socket: HubSocket, topic: string): void {
		const own = this.#sockets.get(socket) ?? new Set<string>();
		this.#sockets.set(socket, own);
		if (own.has(topic)) return;
		own.add(topic);
		let entry = this.#topics.get(topic);
		if (entry === undefined) {
			const sockets = new Set<HubSocket>();
			const unsubscribe = this.#fanout.subscribe(topic, (signal) => {
				for (const member of sockets) member.signal(signal);
			});
			entry = { sockets, unsubscribe };
			this.#topics.set(topic, entry);
		}
		entry.sockets.add(socket);
	}

	/** Unsubscribes `socket` from `topic`. */
	leave(socket: HubSocket, topic: string): void {
		this.#sockets.get(socket)?.delete(topic);
		const entry = this.#topics.get(topic);
		if (entry === undefined) return;
		entry.sockets.delete(socket);
		if (entry.sockets.size === 0) {
			entry.unsubscribe();
			this.#topics.delete(topic);
		}
	}

	/** Unsubscribes `socket` from every topic: it closed. */
	drop(socket: HubSocket): void {
		for (const topic of [...(this.#sockets.get(socket) ?? [])]) this.leave(socket, topic);
		this.#sockets.delete(socket);
	}

	/** The topics with at least one socket here, for tests and `/healthz`. */
	topics(): string[] {
		return [...this.#topics.keys()];
	}

	close(): void {
		this.#stopResync();
		for (const entry of this.#topics.values()) entry.unsubscribe();
		this.#topics.clear();
		this.#sockets.clear();
	}
}
