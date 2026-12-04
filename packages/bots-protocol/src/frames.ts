// Realtime frames between a client and the Worker over one WebSocket, plus the socket shape both ends use.
import { assertValidOp, type Op } from "@knightcode/chord/delta";
import { type Static, type TProperties, Type } from "typebox";
import {
	ApprovalSchema,
	BotSchema,
	BotStatusSchema,
	ComputerStateSchema,
	ConversationViewSchema,
	GroupSchema,
	InboxItemSchema,
} from "./entities.ts";
import { ProtocolError, parse } from "./validate.ts";

/** The part of a WebSocket both the browser and the fake backend provide. The root config has no DOM types. */
export interface WebSocketLike {
	readonly readyState: number;
	send(data: string): void;
	close(code?: number, reason?: string): void;
	addEventListener(type: "open" | "close" | "error", listener: () => void): void;
	addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
	removeEventListener(type: "open" | "close" | "error", listener: () => void): void;
	removeEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
}

const Id = Type.String({ minLength: 1 });

/** A frame about one thread: exactly one of `botId` (a bot's chat) or `groupId` (a group chat). */
const threaded = <T extends string, P extends TProperties>(type: T, properties: P) =>
	Type.Union([
		Type.Object({ type: Type.Literal(type), botId: Id, ...properties }, { additionalProperties: false }),
		Type.Object({ type: Type.Literal(type), groupId: Id, ...properties }, { additionalProperties: false }),
	]);

const plain = <T extends string, P extends TProperties>(type: T, properties: P) =>
	Type.Object({ type: Type.Literal(type), ...properties }, { additionalProperties: false });

export const ClientFrameSchema = Type.Union([
	/** The first frame on every socket: a short-lived ticket. */
	plain("auth", { ticket: Type.String() }),
	/** `since` resumes from a version the client already holds, so a dropped stream continues without gaps. */
	threaded("subscribe", { since: Type.Optional(Type.Number()) }),
	threaded("unsubscribe", {}),
	/** Sent while a run is going, it steers that run. */
	threaded("submit", {
		text: Type.String({ maxLength: 100_000 }),
		requestId: Id,
		attachments: Type.Optional(Type.Array(Id)),
		replyTo: Type.Optional(Id),
		quote: Type.Optional(Type.String()),
	}),
	threaded("stop", {}),
	/** Tries a failed run again, from the note that says it failed (`entryId`). */
	threaded("retry", { entryId: Id }),
	/** Answers a question card. */
	threaded("answer", { entryId: Id, requestId: Id, value: Type.String() }),
]);
export type ClientFrame = Static<typeof ClientFrameSchema>;

// Ops are checked structurally by Chord after the schema accepts the frame.
const OpsSchema = Type.Array(Type.Unsafe<Op>(Type.Array(Type.Unknown(), { minItems: 1 })));

export const ServerEventSchema = Type.Union([
	Type.Object({ kind: Type.Literal("bot"), bot: BotSchema }),
	Type.Object({ kind: Type.Literal("bot-removed"), botId: Id }),
	/** A bot replied: the sidebar shows the reply under its name and moves it up. */
	Type.Object({ kind: Type.Literal("bot-activity"), botId: Id, preview: Type.String(), at: Type.Number() }),
	/** A bot started or finished work, or began or stopped waiting on the owner: the sidebar avatar follows. */
	Type.Object({
		kind: Type.Literal("bot-status"),
		botId: Id,
		status: Type.Optional(BotStatusSchema),
		needsYou: Type.Optional(Type.Boolean()),
	}),
	Type.Object({ kind: Type.Literal("group"), group: GroupSchema }),
	Type.Object({ kind: Type.Literal("inbox"), item: InboxItemSchema }),
	Type.Object({ kind: Type.Literal("approval"), approval: ApprovalSchema }),
	/** `botId`: the state is that bot's own computer's; without it, the account's shared computer's. */
	Type.Object({ kind: Type.Literal("computer"), state: ComputerStateSchema, botId: Type.Optional(Type.String()) }),
	/** A bot moved or clicked its pointer on its computer, in its 1280x800 screen's pixels: the preview draws it. */
	Type.Object({ kind: Type.Literal("cursor"), botId: Id, x: Type.Number(), y: Type.Number(), click: Type.Boolean() }),
	/**
	 * A bot took a step on its computer (opened a page, clicked, typed, read the page): a few words saying what, which the
	 * screen shows by the bot's pointer while it works.
	 */
	Type.Object({ kind: Type.Literal("screen-step"), botId: Id, label: Type.String({ maxLength: 80 }) }),
	/**
	 * A bot's routines changed (the owner or the bot saved one, or a run moved its schedule): clients showing its routines,
	 * the calendar or run history load them again.
	 */
	Type.Object({ kind: Type.Literal("routines"), botId: Id }),
	/** The board changed (a ticket made, moved, commented on or handed out): an open board loads it again. */
	Type.Object({ kind: Type.Literal("board") }),
	/** A page changed: clients showing it load the new version. */
	Type.Object({ kind: Type.Literal("page"), pageId: Id, version: Type.Number() }),
]);
export type ServerEvent = Static<typeof ServerEventSchema>;

export const ServerFrameSchema = Type.Union([
	plain("ready", { accountId: Id }),
	/** A full snapshot of a thread at `version`. */
	threaded("view", { version: Type.Number(), view: ConversationViewSchema }),
	/** Chord delta ops that move the thread from `version - 1` to `version`. */
	threaded("ops", { version: Type.Number(), ops: OpsSchema }),
	plain("event", { event: ServerEventSchema }),
	plain("error", { code: Type.String(), message: Type.String(), requestId: Type.Optional(Id) }),
	/** The server holds the submit or answer with this request id: the client stops keeping it to send again. */
	plain("ack", { requestId: Id }),
]);
export type ServerFrame = Static<typeof ServerFrameSchema>;

export type Frame = ClientFrame | ServerFrame;
const FrameSchema = Type.Union([ClientFrameSchema, ServerFrameSchema]);

/** Serializes a frame for the wire. */
export function encodeFrame(frame: Frame): string {
	return JSON.stringify(frame);
}

/** Parses and checks one wire frame from either side; throws `ProtocolError` on anything else. */
export function decodeFrame(text: string): Frame {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new ProtocolError("", "frame is not valid JSON");
	}
	const frame = parse(FrameSchema, value);
	if (frame.type === "ops")
		frame.ops.forEach((op, index) => {
			try {
				assertValidOp(op);
			} catch (error) {
				throw new ProtocolError(`/ops/${index}`, error instanceof Error ? error.message : "invalid op");
			}
		});
	return frame;
}
