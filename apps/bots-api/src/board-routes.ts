// The board's routes: the account's tickets, and the owner's changes to them. A ticket the owner hands to a bot (on
// creating it or by changing its assignee) wakes that bot with the ticket.
import {
	BoardError,
	boardTickets,
	commentTicket,
	createTicket,
	deleteTicket,
	ticketPrompt,
	updateTicket,
} from "@knightcode/bots-core/board";
import { ownedBot } from "@knightcode/bots-core/bots";
import type { Ticket } from "@knightcode/bots-protocol";
import { type Handlers, HttpError } from "./routes.ts";

const OWNER = { kind: "owner" as const };

/** A board refusal as the route's error. */
const refused = (error: unknown): never => {
	if (error instanceof BoardError)
		throw new HttpError(error.code === "not_found" ? 404 : 400, error.code === "not_found" ? "not_found" : "invalid", error.message);
	throw error;
};

export const BOARD_HANDLERS: Handlers = {
	getBoard: async (deps, principal) => ({
		tickets: await deps.database.account(principal.accountId, (sql) => boardTickets(sql, principal.accountId)),
	}),
	createTicket: async (deps, principal, { title, description, assigneeBotId }) => {
		const accountId = principal.accountId;
		const ticket = await deps.database
			.account(accountId, async (sql) => {
				if (assigneeBotId) await ownedBot(sql, assigneeBotId);
				return createTicket(sql, accountId, { title, ...(description ? { description } : {}), ...(assigneeBotId ? { assigneeBotId } : {}) }, OWNER);
			})
			.catch(refused);
		if (assigneeBotId) await handOver(deps, accountId, ticket, assigneeBotId);
		return ticket;
	},
	updateTicket: async (deps, principal, { id, ...patch }) => {
		const accountId = principal.accountId;
		const { ticket, assigned } = await deps.database
			.account(accountId, async (sql) => {
				if (patch.assigneeBotId) await ownedBot(sql, patch.assigneeBotId);
				return updateTicket(sql, accountId, id, patch);
			})
			.catch(refused);
		if (assigned) await handOver(deps, accountId, ticket, assigned);
		return ticket;
	},
	commentTicket: async (deps, principal, { id, text }) =>
		deps.database.account(principal.accountId, (sql) => commentTicket(sql, principal.accountId, id, text, OWNER)).catch(refused),
	deleteTicket: async (deps, principal, { id }) => {
		await deps.database.account(principal.accountId, (sql) => deleteTicket(sql, principal.accountId, id)).catch(refused);
		return { ok: true };
	},
};

/** The bot a ticket was handed to hears of it: its own run starts on the ticket. */
async function handOver(deps: Parameters<NonNullable<Handlers["createTicket"]>>[0], accountId: string, ticket: Ticket, botId: string) {
	await deps.tellBot(accountId, botId, ticketPrompt(ticket, "The owner"), `ticket:${ticket.id}:${ticket.updatedAt}`);
}
