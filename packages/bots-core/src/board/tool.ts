// my_tickets: a bot's hands on the board. It lists tickets (its own, or all), opens one with its comments, creates one
// (for itself, another bot by name, or nobody), and changes one: status, result, assignee, a comment. Handing a ticket to
// a bot wakes that bot (`assigned`).
import { defineTool, type ToolRegistration } from "@knightcode/durable";
import type { Database } from "@knightcode/bots-ports";
import { TICKET_STATUSES, type Ticket, type TicketStatus } from "@knightcode/bots-protocol";
import { lit, obj, opt, str, union } from "@knightcode/schema";
import {
	BoardError,
	boardTickets,
	commentTicket,
	createTicket,
	dispatchReady,
	findTicket,
	type Handover,
	isReady,
	type TicketPriority,
	updateTicket,
} from "./board.ts";

export interface BoardToolContext {
	database: Database;
	accountId: string;
	botId: string;
	/** The account's bots, to name an assignee. */
	bots(): Promise<{ id: string; name: string }[]>;
	/** A ticket was just handed to `botId`. */
	assigned(ticket: Ticket, botId: string): Promise<void>;
	/** The board changed (the owner's open board reads it again). */
	changed?(): Promise<void>;
}

const STATUS_WORDS: Record<TicketStatus, string> = { todo: "To do", doing: "Doing", blocked: "Blocked", done: "Done" };
const said = (text: string, isError = false) => ({
	output: [{ type: "text" as const, text }],
	...(isError ? { isError: true } : {}),
});

export function boardTool(context: BoardToolContext): ToolRegistration {
	const { database, accountId, botId } = context;
	const nameOf = async (id: string | undefined) =>
		id ? ((await context.bots()).find((bot) => bot.id === id)?.name ?? "a bot") : "nobody";
	const line = async (ticket: Ticket) =>
		`${ticket.ref} [${STATUS_WORDS[ticket.status]}${ticket.priority ? `, ${ticket.priority} priority` : ""}] ${ticket.title} (${ticket.assigneeBotId === botId ? "yours" : await nameOf(ticket.assigneeBotId)})${ticket.waitsOn?.length ? ` waits on ${ticket.waitsOn.join(", ")}` : ""}`;
	const assignee = async (name: string | undefined): Promise<string | null | undefined> => {
		if (name === undefined) return undefined;
		const wanted = name.trim().toLowerCase();
		if (wanted === "" || wanted === "nobody" || wanted === "none") return null;
		if (wanted === "me" || wanted === "myself") return botId;
		const bot = (await context.bots()).find((candidate) => candidate.name.toLowerCase() === wanted);
		if (!bot) throw new BoardError("invalid", `There is no bot named ${name}.`);
		return bot.id;
	};
	/** Wakes the bots tickets were handed to, and hands ready tickets with nobody on them to free dispatch bots. */
	const handOver = async (handovers: readonly Handover[]) => {
		const dispatched = await database.account(accountId, (sql) => dispatchReady(sql, accountId));
		for (const { ticket, botId: to } of [...handovers, ...dispatched])
			if (to !== botId) await context.assigned(ticket, to);
	};
	const waits = (text: string | undefined) =>
		text === undefined
			? undefined
			: text
					.split(/[\s,]+/)
					.map((ref) => ref.trim())
					.filter(Boolean);
	return defineTool({
		name: "my_tickets",
		description:
			"The owner's board of tickets (To do, Doing, Blocked, Done), with priority and waits_on (tickets done first). action list (mine, or all with scope all), open (ref: its description and comments), create (title, description, assignee: a bot's name, me, or nobody), update (ref, with status todo|doing|blocked|done, result, assignee, comment). Assigning a ticket to another bot hands it the work.",
		deferred: true,
		parameters: obj({
			action: union([lit("list"), lit("open"), lit("create"), lit("update")]),
			scope: opt(union([lit("mine"), lit("all")])),
			ref: opt(str()),
			title: opt(str()),
			description: opt(str()),
			status: opt(union(TICKET_STATUSES.map((status) => lit(status)) as never)),
			result: opt(str()),
			assignee: opt(str()),
			comment: opt(str()),
			priority: opt(union([lit("high"), lit("normal"), lit("low")])),
			waits_on: opt(str({ description: "Refs it waits on, comma separated; empty for none" })),
		}),
		execute: async (args) => {
			const by = { kind: "bot" as const, botId };
			try {
				if (args.action === "list") {
					const tickets = (await database.account(accountId, (sql) => boardTickets(sql, accountId))).filter(
						(ticket) => args.scope === "all" || ticket.assigneeBotId === botId,
					);
					if (tickets.length === 0)
						return said(args.scope === "all" ? "The board is empty." : "No tickets are assigned to you.");
					return said((await Promise.all(tickets.map(line))).join("\n"));
				}
				if (args.action === "open") {
					const ticket = findTicket(
						await database.account(accountId, (sql) => boardTickets(sql, accountId)),
						args.ref ?? "",
					);
					if (!ticket) return said(`There is no ticket ${args.ref ?? ""}.`, true);
					const comments = await Promise.all(
						ticket.comments.map(
							async (comment) =>
								`- ${comment.author.kind === "owner" ? "Owner" : await nameOf(comment.author.botId)}: ${comment.text}`,
						),
					);
					return said(
						[
							await line(ticket),
							ticket.description,
							...(ticket.result ? [`Result: ${ticket.result}`] : []),
							...(comments.length ? ["Comments:", ...comments] : []),
						]
							.filter(Boolean)
							.join("\n"),
					);
				}
				if (args.action === "create") {
					if (!args.title?.trim()) return said("Give the ticket a title.", true);
					const to = await assignee(args.assignee);
					const ticket = await database.account(accountId, (sql) =>
						createTicket(
							sql,
							accountId,
							{
								title: args.title!,
								...(args.description ? { description: args.description } : {}),
								...(to ? { assigneeBotId: to } : {}),
								...(args.priority ? { priority: args.priority as TicketPriority } : {}),
								...(waits(args.waits_on)?.length ? { waitsOn: waits(args.waits_on)! } : {}),
							},
							by,
						),
					);
					const ready = isReady(ticket, await database.account(accountId, (sql) => boardTickets(sql, accountId)));
					await handOver(to && ready ? [{ ticket, botId: to }] : []);
					await context.changed?.();
					return said(
						`Created ${ticket.ref}, ${to ? `assigned to ${to === botId ? "you" : await nameOf(to)}` : "assigned to nobody"}.`,
					);
				}
				if (!args.ref) return said("Name the ticket with ref.", true);
				const to = await assignee(args.assignee);
				const { ticket, assigned, ready } = await database.account(accountId, async (sql) => {
					const changed = await updateTicket(sql, accountId, args.ref!, {
						...(args.status ? { status: args.status as TicketStatus } : {}),
						...(args.result !== undefined ? { result: args.result } : {}),
						...(args.title !== undefined ? { title: args.title } : {}),
						...(args.description !== undefined ? { description: args.description } : {}),
						...(to !== undefined ? { assigneeBotId: to } : {}),
						...(args.priority ? { priority: args.priority as TicketPriority } : {}),
						...(args.waits_on !== undefined ? { waitsOn: waits(args.waits_on)! } : {}),
					});
					if (args.comment?.trim())
						return { ...changed, ticket: await commentTicket(sql, accountId, changed.ticket.id, args.comment, by) };
					return changed;
				});
				await handOver([...(assigned ? [{ ticket, botId: assigned }] : []), ...ready]);
				await context.changed?.();
				return said(`Updated: ${await line(ticket)}.`);
			} catch (error) {
				if (error instanceof BoardError) return said(error.message, true);
				throw error;
			}
		},
	}) as ToolRegistration;
}
