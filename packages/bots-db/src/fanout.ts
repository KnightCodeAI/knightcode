// The realtime fanout: after a write commits, a process publishes a signal on a narrow topic (an account, a bot) with
// Postgres NOTIFY; every process that subscribed to the topic hears it on its one LISTEN connection and re-reads what
// changed. Signals are content-free, so a missed one loses nothing a re-read does not repair. The one exception is the
// desktop relay's reply chunks (desktop-reply:<request>), which stream an answer and are never re-read.
import pg from "pg";

/** The NOTIFY channel every signal travels on; the topic is in the payload. */
const CHANNEL = "bots_fanout";
/** NOTIFY payloads are limited to 8000 bytes; a signal stays far below it. */
const MAX_PAYLOAD = 7_000;

/** A signal: which topic changed, and an optional small, content-free detail (a version, an id). */
export interface Signal {
	topic: string;
	detail?: string;
}

/** Publishes a signal. Call after the transaction that made the change committed, or with that transaction's client. */
export async function publish(db: Pick<pg.Pool | pg.PoolClient, "query">, signal: Signal): Promise<void> {
	const payload = JSON.stringify(signal);
	if (payload.length > MAX_PAYLOAD)
		throw new Error(`fanout signal on ${signal.topic} is too large (${payload.length} bytes)`);
	await db.query("SELECT pg_notify($1, $2)", [CHANNEL, payload]);
}

/** One process's subscriptions over one dedicated LISTEN connection. */
export interface Fanout {
	/** Calls `listener` for each signal on `topic` until the returned function is called. */
	subscribe(topic: string, listener: (signal: Signal) => void): () => void;
	/** Called after the connection was lost and opened again: signals in between were missed, so re-read. */
	onReconnect(listener: () => void): () => void;
	close(): Promise<void>;
}

export interface FanoutOptions {
	connectionString: string;
	/** How long to wait before opening a lost connection again; 1 s by default. */
	retryMs?: number;
}

/**
 * Opens the LISTEN connection. It needs a direct connection (not a transaction pooler). When it drops, it is opened
 * again, and every `onReconnect` listener is told, because signals sent meanwhile were lost.
 */
export async function openFanout(options: FanoutOptions): Promise<Fanout> {
	const listeners = new Map<string, Set<(signal: Signal) => void>>();
	const reconnectListeners = new Set<() => void>();
	let client: pg.Client | undefined;
	let closed = false;

	const deliver = (message: pg.Notification) => {
		if (message.channel !== CHANNEL || message.payload === undefined) return;
		let signal: Signal;
		try {
			signal = JSON.parse(message.payload) as Signal;
		} catch {
			return;
		}
		for (const listener of listeners.get(signal.topic) ?? []) {
			try {
				listener(signal);
			} catch (error) {
				console.error(`fanout listener on ${signal.topic} failed`, error);
			}
		}
	};

	const connect = async (): Promise<void> => {
		const next = new pg.Client({
			connectionString: options.connectionString,
			application_name: "bots-fanout",
			keepAlive: true,
		});
		next.on("notification", deliver);
		next.on("error", () => undefined);
		next.on("end", () => {
			if (closed || client !== next) return;
			client = undefined;
			void reconnect();
		});
		await next.connect();
		await next.query(`LISTEN ${CHANNEL}`);
		client = next;
	};

	const reconnect = async (): Promise<void> => {
		while (!closed) {
			await new Promise((resolve) => setTimeout(resolve, options.retryMs ?? 1_000));
			try {
				await connect();
				for (const listener of reconnectListeners) listener();
				return;
			} catch (error) {
				console.warn("fanout: reconnect failed, trying again", error instanceof Error ? error.message : error);
			}
		}
	};

	await connect();
	return {
		subscribe(topic, listener) {
			const set = listeners.get(topic) ?? new Set();
			set.add(listener);
			listeners.set(topic, set);
			return () => {
				set.delete(listener);
				if (set.size === 0) listeners.delete(topic);
			};
		},
		onReconnect(listener) {
			reconnectListeners.add(listener);
			return () => reconnectListeners.delete(listener);
		},
		async close() {
			closed = true;
			const current = client;
			client = undefined;
			await current?.end();
		},
	};
}

/** Topic names, so publishers and subscribers agree. */
export const topics = {
	account: (accountId: string) => `account:${accountId}`,
	bot: (botId: string) => `bot:${botId}`,
	/** A bot's cards changed (an approval asked or answered, a card answered): the process running it shows the change. */
	botCards: (botId: string) => `bot-cards:${botId}`,
	/** A bot's apps or their tools changed: the process running it builds its app tools again. */
	botTools: (botId: string) => `bot-tools:${botId}`,
	/** Work for a bot arrived (a message, an answer): the process running it picks it up. */
	botWork: (botId: string) => `bot-work:${botId}`,
	/** A group's thread changed (a message, a turn, its run started or ended): its open chats read it again. */
	group: (groupId: string) => `group:${groupId}`,
	desktop: (accountId: string) => `desktop:${accountId}`,
	/** The account's local model servers changed: running bots offer the new ones from their next request. */
	accountModels: (accountId: string) => `account-models:${accountId}`,
	desktopReply: (requestId: string) => `desktop-reply:${requestId}`,
	/** A website sign-in got an answer or a cancel: the process running it takes it. */
	signIn: (accountId: string, provider: string) => `sign-in:${accountId}:${provider}`,
};
