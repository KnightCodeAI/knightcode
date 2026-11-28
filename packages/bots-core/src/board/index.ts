// The board topic: the account's tickets and a bot's my_tickets tool.
export {
	BOARD_DOC,
	BoardError,
	boardTickets,
	commentTicket,
	createTicket,
	deleteTicket,
	findTicket,
	ticketPrompt,
	type TicketPatch,
	updateTicket,
} from "./board.ts";
export { type BoardToolContext, boardTool } from "./tool.ts";
