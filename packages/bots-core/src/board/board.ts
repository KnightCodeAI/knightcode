// The board (spec: boards and tickets): the account's tickets, which the owner and their bots move through To do, Doing,
// Blocked and Done. Kept as one account document, changed under its row lock, so two changes at once never lose one.
// Each ticket has a ref ("T-12") people and bots name it by. Assigning a ticket to a bot hands it the work: the caller
// wakes that bot with ticketPrompt.
import type { Ticket, TicketStatus } from "@knightcode/bots-protocol";
import type { Sql } from "@knightcode/bots-ports";
import { readDoc, updateDoc } from "../account/docs.ts";

export const BOARD_DOC = "board";
/** Open tickets a board holds at most; finished ones past DONE_KEPT are dropped, oldest first. */
export const OPEN_TICKETS_MAX = 300;
export const DONE_KEPT = 200;
export const COMMENTS_MAX = 100;

type Board = { next: number; tickets: Ticket[] };
const EMPTY = (): Board => ({ next: 1, tickets: [] });

export type TicketAuthor = Ticket["createdBy"];

export class BoardError extends Error {
	readonly code: "not_found" | "full" | "invalid";
	constructor(code: "not_found" | "full" | "invalid", message: string) {
		super(message);
		this.code = code;
	}
}

/** The account's tickets, oldest first. Runs in the account's scope. */
export async function boardTickets(sql: Sql, accountId: string): Promise<Ticket[]> {
	return (await readDoc(sql, accountId, BOARD_DOC, EMPTY)).tickets;
}

/** A ticket by its id or its ref ("T-12", "t12", "12"). */
export function findTicket(tickets: readonly Ticket[], key: string): Ticket | undefined {
	const wanted = key.trim().toUpperCase();
	const number = /^(?:T-?)?(\d+)$/.exec(wanted)?.[1];
	return tickets.find(
		(ticket) => ticket.id === key || ticket.ref === wanted || (number !== undefined && ticket.ref === `T-${number}`),
	);
}

/** Changes the board under its lock; `work` returns what the caller needs. */
async function change<T>(sql: Sql, accountId: string, work: (board: Board) => T): Promise<T> {
	let out: T;
	await updateDoc(sql, accountId, BOARD_DOC, EMPTY, (board) => {
		out = work(board);
		// Done tickets beyond the kept number go, oldest first; open ones always stay.
		const done = board.tickets.filter((ticket) => ticket.status === "done");
		if (done.length > DONE_KEPT) {
			const drop = new Set(done.slice(0, done.length - DONE_KEPT).map((ticket) => ticket.id));
			board.tickets = board.tickets.filter((ticket) => !drop.has(ticket.id));
		}
		return board;
	});
	return out!;
}

/** A new ticket, To do. */
export async function createTicket(
	sql: Sql,
	accountId: string,
	fields: { title: string; description?: string; assigneeBotId?: string },
	by: TicketAuthor,
	now = Date.now(),
): Promise<Ticket> {
	const title = fields.title.trim();
	if (!title) throw new BoardError("invalid", "A ticket needs a title.");
	return change(sql, accountId, (board) => {
		if (board.tickets.filter((ticket) => ticket.status !== "done").length >= OPEN_TICKETS_MAX)
			throw new BoardError("full", `The board holds ${OPEN_TICKETS_MAX} open tickets. Finish or delete some first.`);
		const ticket: Ticket = {
			id: `tk_${crypto.randomUUID()}`,
			ref: `T-${board.next}`,
			title: title.slice(0, 200),
			description: (fields.description ?? "").slice(0, 10_000),
			status: "todo",
			...(fields.assigneeBotId ? { assigneeBotId: fields.assigneeBotId } : {}),
			createdBy: by,
			comments: [],
			createdAt: now,
			updatedAt: now,
		};
		board.next += 1;
		board.tickets.push(ticket);
		return ticket;
	});
}

export interface TicketPatch {
	title?: string;
	description?: string;
	status?: TicketStatus;
	/** null takes it off its bot. */
	assigneeBotId?: string | null;
	result?: string;
}

/**
 * Changes a ticket. `assigned` is the bot it was just handed to (a new assignee, on a ticket not done), which the
 * caller wakes.
 */
export async function updateTicket(
	sql: Sql,
	accountId: string,
	key: string,
	patch: TicketPatch,
	now = Date.now(),
): Promise<{ ticket: Ticket; assigned?: string }> {
	return change(sql, accountId, (board) => {
		const ticket = findTicket(board.tickets, key);
		if (!ticket) throw new BoardError("not_found", `There is no ticket ${key}.`);
		const before = ticket.assigneeBotId;
		if (patch.title !== undefined && patch.title.trim()) ticket.title = patch.title.trim().slice(0, 200);
		if (patch.description !== undefined) ticket.description = patch.description.slice(0, 10_000);
		if (patch.status !== undefined) ticket.status = patch.status;
		if (patch.result !== undefined) ticket.result = patch.result.slice(0, 4_000);
		if (patch.assigneeBotId === null) delete ticket.assigneeBotId;
		else if (patch.assigneeBotId !== undefined) ticket.assigneeBotId = patch.assigneeBotId;
		ticket.updatedAt = now;
		const assigned =
			ticket.assigneeBotId && ticket.assigneeBotId !== before && ticket.status !== "done"
				? ticket.assigneeBotId
				: undefined;
		return { ticket: structuredClone(ticket), ...(assigned ? { assigned } : {}) };
	});
}

/** Adds a comment; the oldest go past COMMENTS_MAX. */
export async function commentTicket(
	sql: Sql,
	accountId: string,
	key: string,
	text: string,
	by: TicketAuthor,
	now = Date.now(),
): Promise<Ticket> {
	const body = text.trim();
	if (!body) throw new BoardError("invalid", "A comment needs words.");
	return change(sql, accountId, (board) => {
		const ticket = findTicket(board.tickets, key);
		if (!ticket) throw new BoardError("not_found", `There is no ticket ${key}.`);
		ticket.comments.push({ author: by, text: body.slice(0, 4_000), at: now });
		ticket.comments = ticket.comments.slice(-COMMENTS_MAX);
		ticket.updatedAt = now;
		return structuredClone(ticket);
	});
}

export async function deleteTicket(sql: Sql, accountId: string, key: string): Promise<void> {
	await change(sql, accountId, (board) => {
		const ticket = findTicket(board.tickets, key);
		if (!ticket) throw new BoardError("not_found", `There is no ticket ${key}.`);
		board.tickets = board.tickets.filter((other) => other.id !== ticket.id);
	});
}

/** What a bot is told when a ticket is handed to it. */
export function ticketPrompt(ticket: Ticket, from: string): string {
	return [
		`${from} assigned you ticket ${ticket.ref} on the board: "${ticket.title}".`,
		...(ticket.description ? ["", ticket.description] : []),
		"",
		`Move it to Doing when you start (my_tickets, find it with tool_search), comment on it as you go, mark it Blocked with a comment saying why if you cannot go on, and Done with a short result when it is finished.`,
	].join("\n");
}
