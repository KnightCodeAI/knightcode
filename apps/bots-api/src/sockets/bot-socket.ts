// A bot's live socket (`/api/bots/<id>/socket`) on Node: the client's first frame is a ticket, then it subscribes with
// the version it holds. Frames come from the bot's stored deliveries, read when the fanout signals the bot's topic, so
// the socket may be on any process while the bot runs on another. Submits, stops and answers go to the handlers
// (phase 3a wires them to the bot's run). The frame shapes are the protocol's (packages/bots-protocol/src/frames.ts).
import { type ClientFrame, decodeFrame, encodeFrame, ProtocolError, type ServerFrame } from "@knightcode/bots-protocol";
import { framesSince, topics } from "@knightcode/bots-db";
import type pg from "pg";
import type { SocketHub } from "./hub.ts";

/** The socket as both ws and tests provide it. */
export interface ServerSocket {
	send(text: string): void;
	close(code: number, reason: string): void;
}

/** Who the socket acts for, once its ticket is accepted. */
export interface SocketPrincipal {
	accountId: string;
}

/** What the bot socket needs from the rest of the API. */
export interface BotSocketDependencies {
	pool: pg.Pool;
	hub: SocketHub;
	/** Checks a ticket for this bot; undefined when it is not a live ticket of the bot's owner. */
	verifyTicket(ticket: string, botId: string): Promise<SocketPrincipal | undefined>;
	/** A frame other than auth and subscribe: submit, stop, answer. Throws to send the client an error. */
	handle(principal: SocketPrincipal, botId: string, frame: Extract<ClientFrame, { botId: string }>): Promise<void>;
	/** Opens a bot that has stored no view yet (a new bot), so its first full view is written. */
	open?(principal: SocketPrincipal, botId: string): Promise<void>;
}

/** Serves one bot socket. Call `message` with each text frame and `closed` once it closes. */
export function botSocket(socket: ServerSocket, botId: string, dependencies: BotSocketDependencies) {
	let principal: SocketPrincipal | undefined;
	let subscribed = false;
	let sent: number | undefined;
	// Reads run one at a time, in order, so frames go out in version order.
	let reading = Promise.resolve();
	const send = (frame: ServerFrame) => {
		try {
			socket.send(encodeFrame(frame));
		} catch {
			// Closing: the close handler cleans up.
		}
	};
	const catchUp = () => {
		reading = reading
			.then(async () => {
				if (!principal || !subscribed) return;
				const frames = await framesSince(dependencies.pool, principal.accountId, botId, sent);
				// A bot that never ran has no view stored: opening it writes one, and its signal brings it here.
				if (frames.length === 0 && sent === undefined) await dependencies.open?.(principal, botId);
				for (const frame of frames) {
					socket.send(frame.frame);
					sent = frame.version;
				}
			})
			.catch((error: unknown) => console.error(`bot socket ${botId}: catch-up failed`, error));
	};
	const member = { signal: catchUp, resync: catchUp };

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
				principal = frame.type === "auth" ? await dependencies.verifyTicket(frame.ticket, botId) : undefined;
				if (!principal) {
					send({ type: "error", code: "unauthorized", message: "unauthorized" });
					socket.close(4401, "unauthorized");
					return;
				}
				send({ type: "ready", accountId: principal.accountId });
				return;
			}
			if (!("botId" in frame) || frame.botId !== botId) return;
			if (frame.type === "subscribe") {
				subscribed = true;
				sent = frame.since;
				dependencies.hub.join(member, topics.bot(botId));
				catchUp();
				return;
			}
			if (frame.type === "unsubscribe") {
				subscribed = false;
				dependencies.hub.leave(member, topics.bot(botId));
				return;
			}
			try {
				await dependencies.handle(principal, botId, frame);
			} catch {
				send({
					type: "error",
					code: "failed",
					message: "the request failed",
					...("requestId" in frame ? { requestId: frame.requestId } : {}),
				});
			}
		},
		closed(): void {
			dependencies.hub.drop(member);
		},
	};
}
