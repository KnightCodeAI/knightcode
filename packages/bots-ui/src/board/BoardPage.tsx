// The board: the account's tickets in four columns (To do, Doing, Blocked, Done), a form for a new one, and a ticket's
// own dialog to change its status or bot, comment, or delete it. Handing a ticket to a bot wakes that bot with it; bots
// move tickets with their own tool, so the board reads itself again every few seconds while it is open.
import { type Bot, TICKET_STATUSES, type Ticket, type TicketStatus } from "@knightcode/bots-protocol";
import { useEffect, useState } from "react";
import { Plus } from "../icons/index.ts";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Input, Textarea } from "../primitives/Input.tsx";
import { Select } from "../primitives/Select.tsx";
import { useBots, useResource, useStore } from "../state/store.ts";

export const STATUS_NAMES: Record<TicketStatus, string> = {
	todo: "To do",
	doing: "Doing",
	blocked: "Blocked",
	done: "Done",
};
const BOARD = "board";
const REFRESH_MS = 5_000;
const NOBODY = "nobody";

const when = (at: number) =>
	new Date(at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

export function BoardPage({ onClose }: { onClose: () => void }) {
	const store = useStore();
	const { data } = useResource(BOARD, (api) => api.getBoard({}));
	const { data: botList } = useBots();
	const bots = (botList?.bots ?? []).filter((bot) => !bot.archived);
	const [open, setOpen] = useState<string>();
	const [adding, setAdding] = useState(false);
	useEffect(() => {
		const timer = setInterval(() => store.reload(BOARD), REFRESH_MS);
		return () => clearInterval(timer);
	}, [store]);
	const tickets = data?.tickets ?? [];
	const opened = tickets.find((ticket) => ticket.id === open);
	const nameOf = (id: string | undefined) => (id ? (bots.find((bot) => bot.id === id)?.name ?? "A bot") : undefined);
	return (
		<Dialog open onOpenChange={(isOpen) => !isOpen && onClose()} title="Board" width={1080} dataRef="board">
			<div className="kb-board">
				<div className="kb-board__bar">
					<p className="kb-board__hint">
						Hand a ticket to a bot and it starts on it; bots move their tickets as they go.
					</p>
					<Button size="sm" variant="primary" onClick={() => setAdding(true)} data-ref="new-ticket">
						<Plus size={14} /> New ticket
					</Button>
				</div>
				{adding && <NewTicket bots={bots} onDone={() => setAdding(false)} />}
				<div className="kb-board__columns">
					{TICKET_STATUSES.map((status) => {
						const column = tickets.filter((ticket) => ticket.status === status);
						return (
							<section key={status} className="kb-board__column" data-status={status} aria-label={STATUS_NAMES[status]}>
								<h3 className="kb-board__column-title">
									{STATUS_NAMES[status]}
									<span className="kb-board__count">{column.length}</span>
								</h3>
								<ul className="kb-board__tickets">
									{(status === "done" ? [...column].reverse() : column).map((ticket) => (
										<li key={ticket.id}>
											<button
												type="button"
												className="kb-board__ticket"
												data-ref="ticket"
												onClick={() => setOpen(ticket.id)}
											>
												<span className="kb-board__ref">{ticket.ref}</span>
												<span className="kb-board__title">{ticket.title}</span>
												<span className="kb-board__meta">
													{nameOf(ticket.assigneeBotId) ?? "Nobody"}
													{ticket.comments.length > 0 &&
														` · ${ticket.comments.length} ${ticket.comments.length === 1 ? "comment" : "comments"}`}
												</span>
											</button>
										</li>
									))}
								</ul>
								{column.length === 0 && <p className="kb-board__empty">Nothing here</p>}
							</section>
						);
					})}
				</div>
			</div>
			{opened && <TicketDialog ticket={opened} bots={bots} onClose={() => setOpen(undefined)} />}
		</Dialog>
	);
}

/** The new-ticket form, above the columns. */
function NewTicket({ bots, onDone }: { bots: readonly Bot[]; onDone: () => void }) {
	const store = useStore();
	const [title, setTitle] = useState("");
	const [description, setDescription] = useState("");
	const [assignee, setAssignee] = useState(NOBODY);
	const [problem, setProblem] = useState<string>();
	const create = async () => {
		if (!title.trim()) return setProblem("Give it a title.");
		try {
			await store.api.createTicket({
				title: title.trim(),
				...(description.trim() ? { description: description.trim() } : {}),
				...(assignee !== NOBODY ? { assigneeBotId: assignee } : {}),
			});
			store.reload(BOARD);
			onDone();
		} catch {
			setProblem("The ticket was not made. Try again.");
		}
	};
	return (
		<form
			className="kb-board__new"
			onSubmit={(event) => {
				event.preventDefault();
				void create();
			}}
		>
			<Input
				aria-label="Ticket title"
				placeholder="What needs doing"
				value={title}
				autoFocus
				onChange={(event) => setTitle(event.target.value)}
			/>
			<Textarea
				aria-label="Details"
				placeholder="Details (optional)"
				value={description}
				rows={2}
				onChange={(event) => setDescription(event.target.value)}
			/>
			<div className="kb-board__new-row">
				<Select
					label="Hand it to"
					dataRef="new-ticket-assignee"
					value={assignee}
					onValueChange={setAssignee}
					options={[{ value: NOBODY, label: "Nobody yet" }, ...bots.map((bot) => ({ value: bot.id, label: bot.name }))]}
				/>
				{problem && (
					<span className="kb-board__problem" role="alert">
						{problem}
					</span>
				)}
				<span className="kb-board__spacer" />
				<Button size="sm" variant="secondary" onClick={onDone}>
					Cancel
				</Button>
				<Button size="sm" variant="primary" type="submit">
					Add ticket
				</Button>
			</div>
		</form>
	);
}

/** One ticket: its status and bot, its details, result and comments, a comment box, and Delete. */
function TicketDialog({ ticket, bots, onClose }: { ticket: Ticket; bots: readonly Bot[]; onClose: () => void }) {
	const store = useStore();
	const [comment, setComment] = useState("");
	const nameOf = (id: string) => bots.find((bot) => bot.id === id)?.name ?? "A bot";
	const change = async (patch: Partial<Pick<Ticket, "status">> & { assigneeBotId?: string | null }) => {
		await store.api.updateTicket({ id: ticket.id, ...patch });
		store.reload(BOARD);
	};
	const send = async () => {
		if (!comment.trim()) return;
		await store.api.commentTicket({ id: ticket.id, text: comment.trim() });
		setComment("");
		store.reload(BOARD);
	};
	return (
		<Dialog
			open
			onOpenChange={(isOpen) => !isOpen && onClose()}
			title={`${ticket.ref} · ${ticket.title}`}
			width={560}
			dataRef="ticket-dialog"
		>
			<div className="kb-ticket">
				<div className="kb-ticket__fields">
					<label className="kb-ticket__field">
						<span>Status</span>
						<Select
							label="Status"
							dataRef="ticket-status"
							value={ticket.status}
							onValueChange={(status) => void change({ status: status as TicketStatus })}
							options={TICKET_STATUSES.map((status) => ({ value: status, label: STATUS_NAMES[status] }))}
						/>
					</label>
					<label className="kb-ticket__field">
						<span>Bot</span>
						<Select
							label="Bot"
							dataRef="ticket-assignee"
							value={ticket.assigneeBotId ?? NOBODY}
							onValueChange={(value) => void change({ assigneeBotId: value === NOBODY ? null : value })}
							options={[{ value: NOBODY, label: "Nobody" }, ...bots.map((bot) => ({ value: bot.id, label: bot.name }))]}
						/>
					</label>
				</div>
				{ticket.description && <p className="kb-ticket__description">{ticket.description}</p>}
				{ticket.result && (
					<div className="kb-ticket__result">
						<span className="kb-ticket__label">Result</span>
						<p>{ticket.result}</p>
					</div>
				)}
				<div className="kb-ticket__comments">
					<span className="kb-ticket__label">Comments</span>
					{ticket.comments.length === 0 ? (
						<p className="kb-board__empty">No comments yet</p>
					) : (
						<ul>
							{ticket.comments.map((entry, index) => (
								<li key={index} className="kb-ticket__comment">
									<span className="kb-ticket__who">
										{entry.author.kind === "owner" ? "You" : nameOf(entry.author.botId)} · {when(entry.at)}
									</span>
									<p>{entry.text}</p>
								</li>
							))}
						</ul>
					)}
					<form
						className="kb-ticket__reply"
						onSubmit={(event) => {
							event.preventDefault();
							void send();
						}}
					>
						<Input
							aria-label="Add a comment"
							placeholder="Add a comment"
							value={comment}
							onChange={(event) => setComment(event.target.value)}
						/>
						<Button size="sm" variant="secondary" type="submit" disabled={!comment.trim()}>
							Comment
						</Button>
					</form>
				</div>
				<div className="kb-ticket__footer">
					<span className="kb-ticket__who">
						Made by {ticket.createdBy.kind === "owner" ? "you" : nameOf(ticket.createdBy.botId)} · updated{" "}
						{when(ticket.updatedAt)}
					</span>
					<Button
						size="sm"
						variant="subtle"
						onClick={() =>
							void store.api.deleteTicket({ id: ticket.id }).then(() => {
								store.reload(BOARD);
								onClose();
							})
						}
					>
						Delete
					</Button>
				</div>
			</div>
		</Dialog>
	);
}
