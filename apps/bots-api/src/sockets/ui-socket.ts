// The UI's one realtime socket (`/api/socket`, spec section 15): the client's first frame is a ticket, then it
// subscribes to threads by bot. Account events (a bot changed, started or finished work, replied) go to every signed-in
// client; each subscribed bot's frames come from its stored deliveries (bot_frames), read when the fanout signals the
// bot, so the socket may be on any process while the bot runs on another. Submits, stops and answers go to the
// handler, which wakes the bot's run. A group chat is sent whole on each change (its `group:<id>` signal), and the
// owner's message in it starts the group's run. Copied in behaviour from the Worker's user/hub.ts, which kept one
// upstream socket per bot object instead.
import { type ClientFrame, type ConversationView, decodeFrame, encodeFrame, ProtocolError, type ServerEvent, type ServerFrame } from "@knightcode/bots-protocol";
import { accountEventsSince, framesSince, latestAccountEvent, topics } from "@knightcode/bots-db";
import type pg from "pg";
import type { ServerSocket, SocketPrincipal } from "./bot-socket.ts";
import type { HubSocket, SocketHub } from "./hub.ts";

/** What the UI socket needs from the rest of the API. */
export interface UiSocketDependencies {
	pool: pg.Pool;
	hub: SocketHub;
	/** Checks a `socket` ticket; undefined when it is not a live ticket. */
	verifyTicket(ticket: string): Promise<SocketPrincipal | undefined>;
	/** A frame for a bot other than subscribe and unsubscribe: submit, stop, answer. Throws to send the client an error. */
	handle(principal: SocketPrincipal, botId: string, frame: Extract<ClientFrame, { botId: string }>): Promise<void>;
	/** Thrown by `handle` for a bot the account does not own: the client is told `not_found`. */
	isNotFound(error: unknown): boolean;
	/** Opens a bot that has stored no view yet (a new bot), so its first full view is written. Checks ownership. */
	open(principal: SocketPrincipal, botId: string): Promise<void>;
	/** The owner did something in the app: pushes wait while they are here. */
	presence?(principal: SocketPrincipal): Promise<void>;
	/**
	 * Group chats: a group's whole thread (undefined when the account has no such group), and the owner's message in it
	 * with the ids of the files they attached.
	 */
	groups?: {
		view(principal: SocketPrincipal, groupId: string): Promise<ConversationView | undefined>;
		submit(principal: SocketPrincipal, groupId: string, text: string, attachments?: readonly string[]): Promise<void>;
	};
}

/** Presence is recorded at most this often per socket. */
const PRESENCE_EVERY_MS = 15_000;

/** One bot the client watches: the version it holds, and the reads that keep it current, one at a time in order. */
interface Watched {
	sent?: number;
	reading: Promise<void>;
	member: HubSocket;
}

/** Serves one UI socket. Call `message` with each text frame and `closed` once it closes. */
export function uiSocket(socket: ServerSocket, dependencies: UiSocketDependencies) {
	let principal: SocketPrincipal | undefined;
	const watched = new Map<string, Watched>();
	let eventsSent = 0;
	let events = Promise.resolve();
	let presenceAt = 0;
	// The groups this client watches, each read again (whole) when its signal comes, one read at a time.
	const groups = new Map<string, { member: HubSocket; reading: Promise<void> }>();
	let groupVersion = 0;
	const sendGroup = (groupId: string) => {
		const watch = groups.get(groupId);
		if (!watch || !principal || !dependencies.groups) return;
		const reader = principal;
		watch.reading = watch.reading
			.then(async () => {
				const view = await dependencies.groups!.view(reader, groupId);
				if (!view || groups.get(groupId) !== watch) return;
				groupVersion = Math.max(groupVersion + 1, Date.now());
				send({ type: "view", groupId, version: groupVersion, view });
			})
			.catch((error: unknown) => console.error(`ui socket: group ${groupId} failed`, error));
	};
	const unwatchGroup = (groupId: string) => {
		const watch = groups.get(groupId);
		if (!watch) return;
		groups.delete(groupId);
		dependencies.hub.leave(watch.member, topics.group(groupId));
	};
	const groupFrame = async (frame: Extract<ClientFrame, { groupId: string }>) => {
		const groupId = frame.groupId;
		if (frame.type === "unsubscribe") return unwatchGroup(groupId);
		// The account's own group only: another's is no such group.
		if (!dependencies.groups || !principal || !(await dependencies.groups.view(principal, groupId))) {
			send({ type: "error", code: "not_found", message: "no such group" });
			return;
		}
		if (frame.type === "subscribe") {
			if (!groups.has(groupId)) {
				const member: HubSocket = { signal: () => sendGroup(groupId), resync: () => sendGroup(groupId) };
				groups.set(groupId, { member, reading: Promise.resolve() });
				dependencies.hub.join(member, topics.group(groupId));
			}
			sendGroup(groupId);
			return;
		}
		// The run takes as long as the members take: the socket goes on serving frames meanwhile.
		if (frame.type === "submit") {
			// Received is enough here: the group's run starts from it.
			send({ type: "ack", requestId: frame.requestId });
			void dependencies.groups.submit(principal, groupId, frame.text, frame.attachments).catch((error: unknown) => console.error(`ui socket: group ${groupId} run failed`, error));
		}
	};
	const send = (frame: ServerFrame) => {
		try {
			socket.send(encodeFrame(frame));
		} catch {
			// Closing: the close handler cleans up.
		}
	};
	const sendEvents = () => {
		events = events
			.then(async () => {
				if (!principal) return;
				for (const { seq, event } of await accountEventsSince(dependencies.pool, principal.accountId, eventsSent)) {
					send({ type: "event", event: event as ServerEvent });
					eventsSent = seq;
				}
			})
			.catch((error: unknown) => console.error("ui socket: account events failed", error));
	};
	const accountMember: HubSocket = { signal: sendEvents, resync: sendEvents };
	const catchUp = (botId: string) => {
		const watch = watched.get(botId);
		if (!watch || !principal) return;
		const accountId = principal.accountId;
		watch.reading = watch.reading
			.then(async () => {
				if (watched.get(botId) !== watch) return;
				const frames = await framesSince(dependencies.pool, accountId, botId, watch.sent);
				// A bot that never ran has no view stored: opening it writes one, and its signal brings it here.
				if (frames.length === 0 && watch.sent === undefined && principal) await dependencies.open(principal, botId);
				for (const frame of frames) {
					socket.send(frame.frame);
					watch.sent = frame.version;
				}
			})
			.catch((error: unknown) => console.error(`ui socket: catch-up of ${botId} failed`, error));
	};
	const unwatch = (botId: string) => {
		const watch = watched.get(botId);
		if (!watch) return;
		watched.delete(botId);
		dependencies.hub.leave(watch.member, topics.bot(botId));
	};

	return {
		async message(text: string): Promise<void> {
			let frame: ClientFrame;
			try {
				frame = decodeFrame(text) as ClientFrame;
			} catch (error) {
				send({ type: "error", code: "bad_frame", message: error instanceof ProtocolError ? error.message : "bad frame" });
				return;
			}
			if (!principal) {
				const verified = frame.type === "auth" ? await dependencies.verifyTicket(frame.ticket) : undefined;
				if (!verified) {
					send({ type: "error", code: "unauthorized", message: "unauthorized" });
					socket.close(4401, "unauthorized");
					return;
				}
				// Events from now on: what happened before, the client loads with its routes.
				eventsSent = await latestAccountEvent(dependencies.pool, verified.accountId);
				principal = verified;
				dependencies.hub.join(accountMember, topics.account(verified.accountId));
				send({ type: "ready", accountId: verified.accountId });
				return;
			}
			if (frame.type === "auth") return;
			// Only what the owner did counts as being here: a socket resuming after a dropped connection (a subscribe with
			// `since`) or leaving a chat is not, or an idle open app would hold every push forever.
			const byOwner = frame.type !== "unsubscribe" && !(frame.type === "subscribe" && frame.since !== undefined);
			if (byOwner && dependencies.presence && Date.now() - presenceAt > PRESENCE_EVERY_MS) {
				presenceAt = Date.now();
				void dependencies.presence(principal).catch((error: unknown) => console.error("ui socket: presence failed", error));
			}
			if (!("botId" in frame)) return groupFrame(frame);
			const botId = frame.botId;
			if (frame.type === "unsubscribe") return unwatch(botId);
			if (frame.type === "subscribe") {
				let watch = watched.get(botId);
				if (!watch) {
					const member: HubSocket = { signal: () => catchUp(botId), resync: () => catchUp(botId) };
					watch = { reading: Promise.resolve(), member };
					watched.set(botId, watch);
					dependencies.hub.join(member, topics.bot(botId));
				}
				// A subscribe again (a gap, a reconnect) restarts from the version the client says it holds.
				watch.sent = frame.since;
				catchUp(botId);
				return;
			}
			try {
				await dependencies.handle(principal, botId, frame);
				// Held: the client stops keeping it to send again after a reconnect.
				if ("requestId" in frame) send({ type: "ack", requestId: frame.requestId });
			} catch (error) {
				const notFound = dependencies.isNotFound(error);
				send({
					type: "error",
					code: notFound ? "not_found" : "failed",
					message: notFound ? "no such bot" : "the request failed",
					...("requestId" in frame ? { requestId: frame.requestId } : {}),
				});
			}
		},
		closed(): void {
			for (const botId of [...watched.keys()]) unwatch(botId);
			for (const groupId of [...groups.keys()]) unwatchGroup(groupId);
			dependencies.hub.drop(accountMember);
		},
	};
}
