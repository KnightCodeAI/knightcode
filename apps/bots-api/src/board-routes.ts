// The board's routes: the account's tickets, and the owner's changes to them. A ticket the owner hands to a bot (on
// creating it or by changing its assignee) wakes that bot with the ticket once it is ready (what it waits on is done);
// finishing a ticket wakes the bots of the tickets that waited on it; and ready tickets with nobody on them go to the
// board's dispatch bots as they come free.
import {
	BoardError,
	boardDispatch,
	boardTickets,
	commentTicket,
	createTicket,
	deleteTicket,
	dispatchReady,
	type Handover,
	isReady,
	setBoardDispatch,
	ticketPrompt,
	updateTicket,
} from "@knightcode/bots-core/board";
import { ownedBot } from "@knightcode/bots-core/bots";
import { appendAccountEvent } from "@knightcode/bots-db";
import { type Handlers, HttpError } from "./routes.ts";

const OWNER = { kind: "owner" as const };

/** A board refusal as the route's error. */
const refused = (error: unknown): never => {
	if (error instanceof BoardError)
		throw new HttpError(error.code === "not_found" ? 404 : 400, error.code === "not_found" ? "not_found" : "invalid", error.message);
	throw error;
};

type Deps = Parameters<NonNullable<Handlers["createTicket"]>>[0];

export const BOARD_HANDLERS: Handlers = {
	getBoard: async (deps, principal) =>
		deps.database.account(principal.accountId, async (sql) => ({
			tickets: await boardTickets(sql, principal.accountId),
			dispatch: await boardDispatch(sql, principal.accountId),
		})),
	setBoardDispatch: async (deps, principal, { botIds }) => {
		await deps.database.account(principal.accountId, async (sql) => {
			for (const botId of botIds) await ownedBot(sql, botId);
			await setBoardDispatch(sql, principal.accountId, botIds);
		});
		await dispatch(deps, principal.accountId);
		return { ok: true };
	},
	createTicket: async (deps, principal, { title, description, assigneeBotId, priority, waitsOn }) => {
		const accountId = principal.accountId;
		const { ticket, ready } = await deps.database
			.account(accountId, async (sql) => {
				if (assigneeBotId) await ownedBot(sql, assigneeBotId);
				const made = await createTicket(
					sql,
					accountId,
					{ title, ...(description ? { description } : {}), ...(assigneeBotId ? { assigneeBotId } : {}), ...(priority ? { priority } : {}), ...(waitsOn ? { waitsOn } : {}) },
					OWNER,
				);
				return { ticket: made, ready: isReady(made, await boardTickets(sql, accountId)) };
			})
			.catch(refused);
		if (assigneeBotId && ready) await handOver(deps, accountId, [{ ticket, botId: assigneeBotId }]);
		await dispatch(deps, accountId);
		return ticket;
	},
	updateTicket: async (deps, principal, { id, ...patch }) => {
		const accountId = principal.accountId;
		const { ticket, assigned, ready } = await deps.database
			.account(accountId, async (sql) => {
				if (patch.assigneeBotId) await ownedBot(sql, patch.assigneeBotId);
				return updateTicket(sql, accountId, id, patch);
			})
			.catch(refused);
		await handOver(deps, accountId, [...(assigned ? [{ ticket, botId: assigned }] : []), ...ready]);
		await dispatch(deps, accountId);
		return ticket;
	},
	commentTicket: async (deps, principal, { id, text }) => {
		const ticket = await deps.database
			.account(principal.accountId, (sql) => commentTicket(sql, principal.accountId, id, text, OWNER))
			.catch(refused);
		await boardChanged(deps, principal.accountId);
		return ticket;
	},
	deleteTicket: async (deps, principal, { id }) => {
		await deps.database.account(principal.accountId, (sql) => deleteTicket(sql, principal.accountId, id)).catch(refused);
		await dispatch(deps, principal.accountId);
		return { ok: true };
	},
};

/** Each bot a ticket was handed to hears of it: its own run starts on the ticket. */
async function handOver(deps: Deps, accountId: string, handovers: readonly Handover[], from = "The owner") {
	for (const { ticket, botId } of handovers)
		await deps.tellBot(accountId, botId, ticketPrompt(ticket, from), `ticket:${ticket.id}:${ticket.updatedAt}`);
}

/** Ready tickets with nobody on them go to the board's free dispatch bots. */
async function dispatch(deps: Deps, accountId: string) {
	const handed: Handover[] = await deps.database.account(accountId, (sql) => dispatchReady(sql, accountId));
	// Every write ends here: the owner's other tabs show the board as it now is.
	await boardChanged(deps, accountId);
	await handOver(deps, accountId, handed, "The board");
}

/** Tells the owner's open apps the board changed; never fails the change it reports. */
async function boardChanged(deps: Deps, accountId: string): Promise<void> {
	await appendAccountEvent(deps.pool, accountId, { kind: "board" }).catch((error: unknown) =>
		console.error("board event", error),
	);
}

