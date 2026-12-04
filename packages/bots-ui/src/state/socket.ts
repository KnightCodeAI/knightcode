// One realtime connection for the whole UI: authenticates with a ticket, keeps each watched thread's view current by
// applying Chord ops in version order, and resumes from the last version after a reconnect. A message or an answer is
// kept until the server acknowledges it and sent again after a reconnect (the server takes a request id once), so one
// sent on a connection that died without closing (a server replaced during a deploy) is not lost; no acknowledgment
// within ACK_MS means the connection is dead, and it is opened again.
import {
	type ClientFrame,
	type ConversationView,
	decodeFrame,
	encodeFrame,
	type ServerEvent,
	type ServerFrame,
	type WebSocketLike,
} from "@knightcode/bots-protocol";
import { applyImmutable } from "@knightcode/chord/delta";

/** A thread: a bot's chat or a group chat. */
export type ThreadTarget = { botId: string } | { groupId: string };

type Watch = {
	target: ThreadTarget;
	version?: number;
	view?: ConversationView;
	listeners: Set<(view: ConversationView) => void>;
};

const OPEN = 1;
const RECONNECT_MS = [250, 500, 1_000, 2_000, 5_000];
/** How long a sent message may wait for the server's acknowledgment before the connection is taken for dead. */
export const ACK_MS = 10_000;

/** Frames the server acknowledges: they carry a request id. */
type Acked = Extract<ClientFrame, { type: "submit" | "answer" }>;
const isAcked = (frame: ClientFrame): frame is Acked => frame.type === "submit" || frame.type === "answer";

export const threadKey = (target: ThreadTarget) =>
	"botId" in target ? `bot:${target.botId}` : `group:${target.groupId}`;

/** Live threads and events over one socket. */
export class ThreadSocket {
	private readonly connect: () => WebSocketLike;
	private readonly ticket: () => Promise<string>;
	private socket?: WebSocketLike;
	private ready = false;
	private attempts = 0;
	private closed = false;
	private readonly watches = new Map<string, Watch>();
	private readonly eventListeners = new Set<(event: ServerEvent) => void>();
	private readonly readyListeners = new Set<(resumed: boolean) => void>();
	/** The socket was ready once: a later ready is a reconnect, after which events may have been missed. */
	private wasReady = false;
	private readonly errorListeners = new Set<(code: string, message: string) => void>();
	private readonly queue: ClientFrame[] = [];
	/** Sent or waiting messages and answers the server has not acknowledged yet, by request id. */
	private readonly unacked = new Map<string, Acked>();

	constructor(connect: () => WebSocketLike, ticket: () => Promise<string>) {
		this.connect = connect;
		this.ticket = ticket;
	}

	/** Calls `listener` with every new view of `target` until the returned function is called. */
	watch(target: ThreadTarget, listener: (view: ConversationView) => void): () => void {
		const key = threadKey(target);
		let watch = this.watches.get(key);
		if (!watch) {
			watch = { target, listeners: new Set() };
			this.watches.set(key, watch);
			this.send({ type: "subscribe", ...target });
		} else if (watch.view) listener(watch.view);
		watch.listeners.add(listener);
		return () => {
			watch.listeners.delete(listener);
			if (watch.listeners.size > 0) return;
			this.watches.delete(key);
			this.send({ type: "unsubscribe", ...target });
		};
	}

	/** The last view of a watched thread. */
	view(target: ThreadTarget): ConversationView | undefined {
		return this.watches.get(threadKey(target))?.view;
	}

	onEvent(listener: (event: ServerEvent) => void): () => void {
		this.eventListeners.add(listener);
		return () => this.eventListeners.delete(listener);
	}

	/** Calls `listener` each time the socket is ready; `resumed` after a reconnect (events may have been missed). */
	onReady(listener: (resumed: boolean) => void): () => void {
		this.readyListeners.add(listener);
		return () => this.readyListeners.delete(listener);
	}

	onError(listener: (code: string, message: string) => void): () => void {
		this.errorListeners.add(listener);
		return () => this.errorListeners.delete(listener);
	}

	/** Sends a message; while a run is going it steers that run. */
	submit(
		target: ThreadTarget,
		text: string,
		extra: { attachments?: string[]; replyTo?: string; quote?: string } = {},
	): string {
		const requestId = crypto.randomUUID();
		this.send({ type: "submit", ...target, text, requestId, ...extra });
		return requestId;
	}

	stop(target: ThreadTarget): void {
		this.send({ type: "stop", ...target });
	}

	/** Tries the failed run that note `entryId` ended again. */
	retry(target: ThreadTarget, entryId: string): void {
		this.send({ type: "retry", ...target, entryId });
	}

	answer(target: ThreadTarget, entryId: string, value: string): void {
		this.send({ type: "answer", ...target, entryId, value, requestId: crypto.randomUUID() });
	}

	/** Closes the connection; `reopen` starts it again (React runs an effect's cleanup and setup twice in development). */
	close(): void {
		this.closed = true;
		const socket = this.socket;
		this.socket = undefined;
		this.ready = false;
		socket?.close();
	}

	/** Undoes `close`: every watched thread resumes from the version it holds, so nothing is missed or repeated. */
	reopen(): void {
		if (!this.closed) return;
		this.closed = false;
		if (this.watches.size === 0 && this.queue.length === 0) return;
		for (const watch of this.watches.values())
			this.queue.unshift({ type: "subscribe", ...watch.target, since: watch.version });
		void this.open();
	}

	private send(frame: ClientFrame): void {
		if (isAcked(frame)) this.unacked.set(frame.requestId, frame);
		this.queue.push(frame);
		if (!this.socket) void this.open();
		else this.flush();
	}

	private flush(): void {
		const socket = this.socket;
		if (!this.ready || !socket || socket.readyState !== OPEN) return;
		const frames = this.queue.splice(0);
		for (const frame of frames) socket.send(encodeFrame(frame));
		const waiting = frames.filter(isAcked).map((frame) => frame.requestId);
		if (waiting.length === 0) return;
		// Still unacknowledged on the same connection: it died without closing, so it is opened again and they go again.
		setTimeout(() => {
			if (socket === this.socket && waiting.some((id) => this.unacked.has(id))) {
				this.reconnect(socket);
				socket.close();
			}
		}, ACK_MS);
	}

	private async open(): Promise<void> {
		const socket = this.connect();
		this.socket = socket;
		this.ready = false;
		let started = false;
		const start = async () => {
			if (started) return;
			started = true;
			socket.send(encodeFrame({ type: "auth", ticket: await this.ticket() }));
		};
		socket.addEventListener("message", (event) => this.receive(String(event.data)));
		socket.addEventListener("close", () => this.reconnect(socket));
		socket.addEventListener("open", () => void start());
		// The in-memory fake opens synchronously; a browser socket fires "open" later.
		if (socket.readyState === OPEN) await start();
	}

	private reconnect(socket: WebSocketLike): void {
		if (this.closed || socket !== this.socket) return;
		this.socket = undefined;
		this.ready = false;
		const delay = RECONNECT_MS[Math.min(this.attempts++, RECONNECT_MS.length - 1)];
		setTimeout(() => {
			if (this.closed) return;
			// Resume every watched thread from the version it holds, so nothing is missed or repeated.
			for (const watch of this.watches.values())
				this.queue.push({ type: "subscribe", ...watch.target, since: watch.version });
			// Then what the server never acknowledged, in the order it was sent: it takes a request id once.
			for (const frame of this.unacked.values()) if (!this.queue.includes(frame)) this.queue.push(frame);
			void this.open();
		}, delay);
	}

	private receive(text: string): void {
		let frame: ServerFrame;
		try {
			frame = decodeFrame(text) as ServerFrame;
		} catch {
			return;
		}
		if (frame.type === "ready") {
			this.ready = true;
			this.attempts = 0;
			this.flush();
			const resumed = this.wasReady;
			this.wasReady = true;
			for (const listener of this.readyListeners) listener(resumed);
		} else if (frame.type === "event") for (const listener of this.eventListeners) listener(frame.event);
		else if (frame.type === "ack") this.unacked.delete(frame.requestId);
		else if (frame.type === "error") {
			// Refused is answered too: it is not sent again.
			if (frame.requestId) this.unacked.delete(frame.requestId);
			for (const listener of this.errorListeners) listener(frame.code, frame.message);
		} else if (frame.type === "view" || frame.type === "ops") this.applyThread(frame);
	}

	private applyThread(frame: Extract<ServerFrame, { type: "view" | "ops" }>): void {
		const target: ThreadTarget = "botId" in frame ? { botId: frame.botId } : { groupId: frame.groupId };
		const watch = this.watches.get(threadKey(target));
		if (!watch) return;
		if (frame.type === "view") {
			watch.view = frame.view;
			watch.version = frame.version;
		} else {
			if (watch.version === undefined || frame.version <= watch.version) return;
			if (frame.version !== watch.version + 1 || !watch.view) {
				// A gap: ask again from the version held, and take whatever comes back.
				this.send({ type: "subscribe", ...target, since: watch.version });
				return;
			}
			watch.view = applyImmutable(watch.view, frame.ops);
			watch.version = frame.version;
		}
		for (const listener of watch.listeners) listener(watch.view);
	}
}
