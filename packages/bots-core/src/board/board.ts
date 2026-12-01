// The board (spec: boards and tickets): the account's tickets, which the owner and their bots move through To do, Doing,
// Blocked and Done. Kept as one account document, changed under its row lock, so two changes at once never lose one.
// Each ticket has a ref ("T-12") people and bots name it by. Assigning a ticket to a bot hands it the work: the caller
// wakes that bot with ticketPrompt.
import type { Ticket, TicketStatus } from "@knightcode/bots-protocol";
import type { Sql } from "@knightcode/bots-ports";
import { readDoc, updateDoc } from "../account/docs.ts";
import { isPaused } from "../bots/bots.ts";

export const BOARD_DOC = "board";
/** Open tickets a board holds at most; finished ones past DONE_KEPT are dropped, oldest first. */
export const OPEN_TICKETS_MAX = 300;
export const DONE_KEPT = 200;
export const COMMENTS_MAX = 100;

type Board = { next: number; tickets: Ticket[]; dispatch?: string[] };

export type TicketPriority = "high" | "normal" | "low";

/** Whether every ticket `ticket` waits on is done (a deleted one counts as done). */
export function isReady(ticket: Ticket, tickets: readonly Ticket[]): boolean {
	return (ticket.waitsOn ?? []).every((ref) => {
		const other = findTicket(tickets, ref);
		return !other || other.status === "done";
	});
}

/** The refs a ticket may wait on: existing tickets, never itself, none that (directly or not) waits on it. */
function checkedWaits(tickets: readonly Ticket[], self: string | undefined, refs: readonly string[]): string[] {
	const out: string[] = [];
	for (const ref of refs) {
		const other = findTicket(tickets, ref);
		if (!other) throw new BoardError("invalid", `There is no ticket ${ref} to wait on.`);
		if (other.ref === self) throw new BoardError("invalid", "A ticket cannot wait on itself.");
		// A loop would leave both waiting for ever.
		const seen = new Set<string>();
		const reaches = (from: Ticket): boolean =>
			(from.waitsOn ?? []).some((next) => {
				if (next === self) return true;
				if (seen.has(next)) return false;
				seen.add(next);
				const ticket = findTicket(tickets, next);
				return ticket ? reaches(ticket) : false;
			});
		if (self && reaches(other)) throw new BoardError("invalid", `${other.ref} already waits on ${self}.`);
		if (!out.includes(other.ref)) out.push(other.ref);
	}
	return out;
}

const priorityOf = (value: TicketPriority | undefined) => (value === "high" || value === "low" ? value : undefined);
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
	fields: {
		title: string;
		description?: string;
		assigneeBotId?: string;
		priority?: TicketPriority;
		waitsOn?: string[];
	},
	by: TicketAuthor,
	now = Date.now(),
): Promise<Ticket> {
	const title = fields.title.trim();
	if (!title) throw new BoardError("invalid", "A ticket needs a title.");
	return change(sql, accountId, (board) => {
		if (board.tickets.filter((ticket) => ticket.status !== "done").length >= OPEN_TICKETS_MAX)
			throw new BoardError("full", `The board holds ${OPEN_TICKETS_MAX} open tickets. Finish or delete some first.`);
		const waitsOn = fields.waitsOn?.length ? checkedWaits(board.tickets, `T-${board.next}`, fields.waitsOn) : [];
		const priority = priorityOf(fields.priority);
		const ticket: Ticket = {
			id: `tk_${crypto.randomUUID()}`,
			ref: `T-${board.next}`,
			...(priority ? { priority } : {}),
			...(waitsOn.length ? { waitsOn } : {}),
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
	priority?: TicketPriority;
	/** The refs it waits on, all of them (an empty list waits on nothing). */
	waitsOn?: string[];
}

/** A ticket's bot to wake for it, now that it is ready. */
export type Handover = { ticket: Ticket; botId: string };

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
): Promise<{ ticket: Ticket; assigned?: string; ready: Handover[] }> {
	return change(sql, accountId, (board) => {
		const ticket = findTicket(board.tickets, key);
		if (!ticket) throw new BoardError("not_found", `There is no ticket ${key}.`);
		const before = ticket.assigneeBotId;
		const wasDone = ticket.status === "done";
		// Tickets waiting on this one, assigned and not ready yet: they may become ready below.
		const waiting = board.tickets.filter(
			(other) =>
				other.assigneeBotId &&
				other.status !== "done" &&
				(other.waitsOn ?? []).includes(ticket.ref) &&
				!isReady(other, board.tickets),
		);
		if (patch.waitsOn !== undefined) {
			const waits = checkedWaits(board.tickets, ticket.ref, patch.waitsOn);
			if (waits.length) ticket.waitsOn = waits;
			else delete ticket.waitsOn;
		}
		if (patch.priority !== undefined) {
			const priority = priorityOf(patch.priority);
			if (priority) ticket.priority = priority;
			else delete ticket.priority;
		}
		if (patch.title !== undefined && patch.title.trim()) ticket.title = patch.title.trim().slice(0, 200);
		if (patch.description !== undefined) ticket.description = patch.description.slice(0, 10_000);
		if (patch.status !== undefined) ticket.status = patch.status;
		if (patch.result !== undefined) ticket.result = patch.result.slice(0, 4_000);
		if (patch.assigneeBotId === null) delete ticket.assigneeBotId;
		else if (patch.assigneeBotId !== undefined) ticket.assigneeBotId = patch.assigneeBotId;
		ticket.updatedAt = now;
		// A ticket handed to a bot wakes it only once it is ready; until then it waits on the board.
		const assigned =
			ticket.assigneeBotId &&
			ticket.assigneeBotId !== before &&
			ticket.status !== "done" &&
			isReady(ticket, board.tickets)
				? ticket.assigneeBotId
				: undefined;
		// Finished: the tickets that waited only on it are ready, and their bots are woken.
		const ready =
			!wasDone && ticket.status === "done"
				? waiting
						.filter((other) => isReady(other, board.tickets))
						.map((other) => ({ ticket: structuredClone(other), botId: other.assigneeBotId! }))
				: [];
		return { ticket: structuredClone(ticket), ...(assigned ? { assigned } : {}), ready };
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

/** The bots ready tickets with nobody on them are handed to; empty when the owner hands them out by hand. */
export async function boardDispatch(sql: Sql, accountId: string): Promise<string[]> {
	return (await readDoc(sql, accountId, BOARD_DOC, EMPTY)).dispatch ?? [];
}

export async function setBoardDispatch(sql: Sql, accountId: string, botIds: readonly string[]): Promise<void> {
	await change(sql, accountId, (board) => {
		board.dispatch = [...new Set(botIds)].slice(0, 50);
	});
}

const RANK: Record<TicketPriority, number> = { high: 0, normal: 1, low: 2 };

/**
 * Hands ready To do tickets with nobody on them to the dispatch bots that are free (not working, and with no ticket in
 * Doing or a ready To do ticket of their own), highest priority first, then oldest. The handovers, for the caller to
 * wake. Runs in the account's scope.
 */
export async function dispatchReady(
	sql: Sql,
	accountId: string,
	options: { justFinished?: string } = {},
	now = Date.now(),
): Promise<Handover[]> {
	const pool = await boardDispatch(sql, accountId);
	if (pool.length === 0) return [];
	const { rows } = await sql.query<{ bot_id: string }>(
		"SELECT bot_id FROM bot_meta WHERE key = 'status' AND value = 'working'",
	);
	const working = new Set(rows.map((row) => row.bot_id));
	// A bot whose run just ended is free, whatever its status says while its run winds down.
	if (options.justFinished) working.delete(options.justFinished);
	const resting = new Set<string>();
	for (const botId of pool) if (await isPaused(sql, accountId, botId)) resting.add(botId);
	return change(sql, accountId, (board) => {
		const busy = (botId: string) =>
			working.has(botId) ||
			resting.has(botId) ||
			board.tickets.some(
				(ticket) =>
					ticket.assigneeBotId === botId &&
					(ticket.status === "doing" || (ticket.status === "todo" && isReady(ticket, board.tickets))),
			);
		const free = pool.filter((botId) => !busy(botId));
		const open = board.tickets
			.filter((ticket) => ticket.status === "todo" && !ticket.assigneeBotId && isReady(ticket, board.tickets))
			.sort((a, b) => RANK[a.priority ?? "normal"] - RANK[b.priority ?? "normal"] || a.createdAt - b.createdAt);
		const out: Handover[] = [];
		for (const ticket of open) {
			const botId = free.shift();
			if (!botId) break;
			ticket.assigneeBotId = botId;
			ticket.updatedAt = now;
			out.push({ ticket: structuredClone(ticket), botId });
		}
		return out;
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
		`${from} assigned you ticket ${ticket.ref} on the board: "${ticket.title}"${ticket.priority === "high" ? " (high priority)" : ""}.`,
		...(ticket.waitsOn?.length
			? [`It waited on ${ticket.waitsOn.join(", ")}, which are done: read their results if you need them.`]
			: []),
		...(ticket.description ? ["", ticket.description] : []),
		"",
		`Move it to Doing when you start (my_tickets, find it with tool_search), comment on it as you go, mark it Blocked with a comment saying why if you cannot go on, and Done with a short result when it is finished.`,
	].join("\n");
}
