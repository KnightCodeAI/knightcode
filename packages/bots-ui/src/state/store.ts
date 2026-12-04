// The UI's data: a keyed cache of API reads, live updates from socket events, and hooks over both.
import type {
	ApiClient,
	Bot,
	ConversationView,
	Group,
	Section,
	ServerEvent,
	WebSocketLike,
} from "@knightcode/bots-protocol";
import { ApiError } from "@knightcode/bots-protocol";
import { createContext, useCallback, useContext, useEffect, useState, useSyncExternalStore } from "react";
import { type BotCursor, cursorKey, type ScreenStep, screenStepKey, stepCursor, stepScreen } from "./cursor.ts";
import { type ThreadSocket, type ThreadTarget, threadKey } from "./socket.ts";

type Entry = { data?: unknown; error?: Error; pending?: Promise<void>; loader?: () => Promise<unknown> };

/** Times a read that failed for a passing reason (the server restarting) is tried again before the error stays. */
const LOAD_RETRIES = 3;

/** A tab hidden this long reads its screens again when it is shown: changes may have come while it slept, or a sign-in,
 * payment or install finished in the tab it opened. */
const HIDDEN_REFRESH_MS = 5_000;

/** Reads that never change once loaded (a link's preview, a file, a past version): never read again. */
const FIXED_KEYS = ["link:", "file:", "page-versions:", "instructions:", "bot-tools:"];

/** What every screen reads and writes through. */
export class BotsStore {
	readonly api: ApiClient;
	readonly socket: ThreadSocket;
	private readonly entries = new Map<string, Entry>();
	private readonly listeners = new Set<() => void>();
	private version = 0;

	constructor(api: ApiClient, socket: ThreadSocket) {
		this.api = api;
		this.socket = socket;
		socket.onEvent((event) => this.applyEvent(event));
		// Back after a dropped connection: events sent meanwhile are gone, so every screen reads its data again.
		socket.onReady?.((resumed) => resumed && this.refreshAll());
		// A tab shown again after a while (its socket may have slept with it) does the same.
		if (typeof document !== "undefined") {
			let hiddenAt: number | undefined;
			document.addEventListener("visibilitychange", () => {
				if (document.visibilityState === "hidden") hiddenAt = Date.now();
				else if (hiddenAt !== undefined && Date.now() - hiddenAt >= HIDDEN_REFRESH_MS) {
					hiddenAt = undefined;
					this.refreshAll();
				} else hiddenAt = undefined;
			});
		}
	}

	/** Reads every loaded screen's data again (not what never changes): after a reconnect or a long hidden spell. */
	refreshAll(): void {
		for (const key of this.entries.keys()) if (!FIXED_KEYS.some((prefix) => key.startsWith(prefix))) this.reload(key);
	}

	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	};

	/** Changes whenever any cached value changes; for useSyncExternalStore. */
	snapshot = (): number => this.version;

	/** The cached value for `key`, loading it with `loader` the first time. */
	read<T>(key: string, loader: () => Promise<T>): Entry {
		let entry = this.entries.get(key);
		if (!entry) {
			entry = { loader };
			this.entries.set(key, entry);
			this.load(key, entry);
		}
		return entry;
	}

	/** The cached value at `key` without loading it: values only events and writes set. */
	peek<T>(key: string): T | undefined {
		return this.entries.get(key)?.data as T | undefined;
	}

	/** Loads `key` again; screens call it after a write. */
	reload(key: string): void {
		const entry = this.entries.get(key);
		if (entry?.loader) this.load(key, entry);
	}

	/** Loads again every loaded key that starts with `prefix`: one list read under several keys (skills per bot). */
	reloadAll(prefix: string): void {
		for (const key of this.entries.keys()) if (key.startsWith(prefix)) this.reload(key);
	}

	/** Replaces a cached value, as a write's response or a live event does. */
	set<T>(key: string, update: (current: T | undefined) => T | undefined): void {
		const entry = this.entries.get(key) ?? {};
		entry.data = update(entry.data as T | undefined);
		this.entries.set(key, entry);
		this.changed();
	}

	private load(key: string, entry: Entry, attempt = 0): void {
		const loader = entry.loader;
		if (!loader) return;
		entry.pending = loader().then(
			(data) => {
				entry.data = data;
				entry.error = undefined;
				entry.pending = undefined;
				this.changed();
			},
			(error: unknown) => {
				entry.error = error instanceof Error ? error : new Error(String(error));
				entry.pending = undefined;
				this.changed();
				// A dropped connection or a server hiccup is tried again (1, 2, 4 s); a refusal (4xx) is the answer.
				const transient = !(error instanceof ApiError) || error.status >= 500 || error.code === "bad_response";
				if (transient && attempt < LOAD_RETRIES)
					setTimeout(
						() => {
							if (this.entries.get(key) === entry && !entry.pending) this.load(key, entry, attempt + 1);
						},
						1000 * 2 ** attempt,
					);
			},
		);
	}

	private changed(): void {
		this.version++;
		for (const listener of this.listeners) listener();
	}

	private applyEvent(event: ServerEvent): void {
		if (event.kind === "bot") {
			this.set<BotList>(BOTS, (list) => list && { ...list, bots: upsert(list.bots, event.bot) });
			// Archived or restored elsewhere, or made by a managing bot: the lists that hold it.
			this.reload("bots:archived");
			this.reloadAll("managed:");
		} else if (event.kind === "bot-removed") {
			this.set<BotList>(BOTS, (list) => list && { ...list, bots: list.bots.filter((b) => b.id !== event.botId) });
			this.reload("bots:archived");
			this.reloadAll("managed:");
		} else if (event.kind === "bot-status") {
			const { kind: _, botId, ...change } = event;
			// A run starting or ending moves an API task along.
			this.reload("api-tasks");
			this.set<BotList>(
				BOTS,
				(list) => list && { ...list, bots: list.bots.map((b) => (b.id === botId ? { ...b, ...change } : b)) },
			);
		} else if (event.kind === "bot-activity") {
			// New activity can be a file the bot made (share_file, a screenshot) or a note it saved: those lists, if
			// loaded, are stale.
			this.reload(`files:${event.botId}:bot-output`);
			this.reload(`notes:${event.botId}`);
			// Or a skill it saved, which the `/` menus of every bot read.
			this.reloadAll("skills:");
			// Or open work it noted, a note shared with every bot, steps it saved, a reply to another bot, an API
			// task it finished; and the spend and caps its turn used.
			this.reload(`open-work:${event.botId}`);
			this.reload("memory:shared");
			this.reload(`saved-steps:${event.botId}`);
			this.reloadAll(`exchange:${event.botId}:`);
			this.reload("api-tasks");
			this.reload("usage");
			this.reload("usage-caps");
			this.reload("billing");
			this.set<BotList>(
				BOTS,
				(list) =>
					list && {
						...list,
						bots: list.bots.map((b) =>
							b.id === event.botId ? { ...b, preview: event.preview, lastActivityAt: event.at } : b,
						),
					},
			);
		} else if (event.kind === "group")
			this.set<BotList>(BOTS, (list) => list && { ...list, groups: upsert(list.groups, event.group) });
		else if (event.kind === "computer")
			this.set(event.botId ? `${COMPUTER}:${event.botId}` : COMPUTER, () => event.state);
		else if (event.kind === "cursor")
			this.set<BotCursor>(cursorKey(event.botId), (prev) => stepCursor(prev, event, performance.now()));
		else if (event.kind === "screen-step")
			this.set<ScreenStep>(screenStepKey(event.botId), (prev) => stepScreen(prev, event.label, performance.now()));
		else if (event.kind === "routines") {
			// Saved here, in another tab or by the bot, or moved by a run: every view of routines loads them again.
			this.reloadAll("routines:");
			this.reloadAll("routine:");
			this.reloadAll("routine-calendar:");
			this.reloadAll("runs:");
		} else if (event.kind === "board") this.reload("board");
		else if (event.kind === "inbox") this.reload(INBOX);
		else if (event.kind === "approval") this.reload(INBOX);
		else if (event.kind === "page") {
			this.reload(`page:${event.pageId}`);
			this.reload("pages");
		}
	}
}

export interface BotList {
	bots: Bot[];
	groups: Group[];
	sections: Section[];
	pins: string[];
}

export const BOTS = "bots";
export const INBOX = "inbox";
export const COMPUTER = "computer";
/** Where a bot's computer state is kept: its own computer's, or the shared one's. */
export const computerKey = (bot: { id: string; privateComputer?: boolean } | undefined) =>
	bot?.privateComputer ? `${COMPUTER}:${bot.id}` : COMPUTER;

function upsert<T extends { id: string }>(list: T[], item: T): T[] {
	return list.some((x) => x.id === item.id) ? list.map((x) => (x.id === item.id ? item : x)) : [...list, item];
}

export const StoreContext = createContext<BotsStore | null>(null);

/** The store of the nearest `BotsApp`. */
export function useStore(): BotsStore {
	const store = useContext(StoreContext);
	if (!store) throw new Error("useStore needs a BotsApp above it");
	return store;
}

export interface Resource<T> {
	data: T | undefined;
	error: Error | undefined;
	loading: boolean;
	reload: () => void;
}

/** A cached API read; `key` null skips it. */
export function useResource<T>(key: string | null, loader: (api: ApiClient) => Promise<T>): Resource<T> {
	const store = useStore();
	useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
	const entry = key ? store.read(key, () => loader(store.api)) : undefined;
	const reload = useCallback(() => key && store.reload(key), [store, key]);
	return {
		data: entry?.data as T | undefined,
		error: entry?.error,
		loading: Boolean(entry?.pending) && entry?.data === undefined,
		reload,
	};
}

/** Every bot, group and sidebar section, kept live. */
export function useBots(): Resource<BotList> {
	return useResource(BOTS, (api) => api.listBots({}));
}

/** One bot, from the live list. */
export function useBot(id: string | undefined): Bot | undefined {
	return useBots().data?.bots.find((bot) => bot.id === id);
}

/** A thread's live view: undefined until the first snapshot arrives. */
export function useConversation(target: ThreadTarget | undefined): ConversationView | undefined {
	const store = useStore();
	const key = target ? threadKey(target) : undefined;
	const [view, setView] = useState<ConversationView | undefined>(() =>
		target ? store.socket.view(target) : undefined,
	);
	useEffect(() => {
		if (!target) return;
		setView(store.socket.view(target));
		return store.socket.watch(target, setView);
		// `key` stands for the target: a new object naming the same thread must not resubscribe.
	}, [store, key]);
	return view;
}

/** Everything `BotsApp` needs from its host: the API and a socket factory. */
export interface BotsClient {
	api: ApiClient;
	connect: () => WebSocketLike;
}

/** A value only events and writes set (no loader), re-rendering when it changes. */
export function useLive<T>(key: string): T | undefined {
	const store = useStore();
	useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
	return store.peek<T>(key);
}
