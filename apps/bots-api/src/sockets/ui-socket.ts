// The UI's one realtime socket (`/api/socket`, spec section 15): the client's first frame is a ticket, then it
// subscribes to threads by bot. Account events (a bot changed, started or finished work, replied) go to every signed-in
// client; each subscribed bot's frames come from its stored deliveries (bot_frames), read when the fanout signals the
// bot, so the socket may be on any process while the bot runs on another. Submits, stops and answers go to the
// handler, which wakes the bot's run. Copied in behaviour from the Worker's user/hub.ts, which kept one upstream socket
// per bot object instead; groups arrive with their topic in phase 3b.
import { type ClientFrame, decodeFrame, encodeFrame, ProtocolError, type ServerEvent, type ServerFrame } from "@knightcode/bots-protocol";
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
			// Groups arrive with their topic: until then the client is told there is no such group.
			if (!("botId" in frame)) {
				send({ type: "error", code: "not_found", message: "no such group" });
				return;
			}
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
			dependencies.hub.drop(accountMember);
		},
	};
}
