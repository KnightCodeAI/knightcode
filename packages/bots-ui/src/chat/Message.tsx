// One transcript row: a message bubble, a card, a bot-to-bot row, a routine's run, a passed group turn or an event.
import {
	type AnswerCard as AnswerCardData,
	type Bot,
	type Entry,
	parseAnswerCard,
	type RoutineRunEntry,
	previewLine,
} from "@knightcode/bots-protocol";
import { BotAvatarView } from "../avatar/BotAvatarView.tsx";
import { Button } from "../primitives/Button.tsx";
import { navigate } from "../shell/routes.ts";
import { BotMessageRow } from "./BotMessageRow.tsx";
import { type CardActions, CardView } from "./cards/CardView.tsx";
import { FileList } from "./FilePreview.tsx";
import { type BotMessageEntry, formatTime, type Place } from "./layout.ts";
import { firstLink, LinkPreview } from "./LinkPreview.tsx";
import { type MessageActionHandlers, MessageActions, Reactions } from "./MessageActions.tsx";
import { AnswerCard } from "./rich/AnswerCard.tsx";
import { Markdown } from "./rich/Markdown.tsx";
import { RoutineRunRow } from "./RoutineRun.tsx";
import { ToolActivity } from "./ToolActivity.tsx";

export type ChatActions = CardActions &
	MessageActionHandlers & {
		/** Tries again the failed run the note `entryId` ended (a bot's own chat only). */
		retry?: (entryId: string) => void;
		/** Puts text in the message box to edit and send. */
		draft?: (text: string) => void;
	};

export interface MessageProps {
	entry: Entry;
	place: Place;
	/** Bots by id, for names in group chats and bot-to-bot rows. */
	bots: ReadonlyMap<string, Bot>;
	/** The bot whose thread this is, or undefined in a group chat. */
	botId?: string;
	botName?: string;
	actions: ChatActions;
	/** The text of the message this one replies to. */
	replyText?: string;
	/** A page card whose page has a newer card further down. */
	updatedBelow?: boolean;
	/** A bot-to-bot row's consecutive bot messages (layout's `run`). */
	run?: BotMessageEntry[];
	/** Quiet runs of one routine in a row (layout's `runs`). */
	runs?: RoutineRunEntry[];
	/** Shown to read only (a bot exchange): no reactions or message actions. */
	readOnly?: boolean;
}

const BUBBLE_PLACE: Record<Place, string> = {
	single: "",
	first: " kb-bubble--first",
	middle: " kb-bubble--middle",
	last: " kb-bubble--last",
};

type Piece = { text: string } | { card: AnswerCardData };

/**
 * A bot's reply cut at its answer cards (complete ```card blocks that are cards), in order, so each card sits in the
 * transcript on its own rather than as a box inside the bubble. A reply with no card is one piece of text.
 */
function splitCards(text: string): Piece[] {
	const pieces: Piece[] = [];
	let rest = 0;
	for (const match of text.matchAll(/```card[^\n]*\n([\s\S]*?)```/g)) {
		const card = parseAnswerCard(match[1]!);
		if (!card) continue;
		const before = text.slice(rest, match.index).trim();
		if (before) pieces.push({ text: before });
		pieces.push({ card });
		rest = match.index + match[0].length;
	}
	if (!pieces.length) return [{ text }];
	const after = text.slice(rest).trim();
	if (after) pieces.push({ text: after });
	return pieces;
}

/** A piece below the reply's first: a card on its own, or the words after a card in a bubble of their own. */
function PieceView({ piece }: { piece: Piece }) {
	return "card" in piece ? (
		<AnswerCard card={piece.card} />
	) : (
		<div className="kb-bubble">
			<Markdown className="kb-prose" text={piece.text} />
		</div>
	);
}

/** Renders one entry as its row. */
export function Message({
	entry,
	place,
	bots,
	botId,
	botName,
	actions,
	replyText,
	updatedBelow,
	run,
	runs,
	readOnly,
}: MessageProps) {
	const time = (
		<time
			className="kb-time"
			data-ref="row-time"
			dateTime={new Date(entry.createdAt).toISOString()}
			aria-label={formatTime(entry.createdAt)}
		>
			{formatTime(entry.createdAt)}
		</time>
	);
	switch (entry.kind) {
		case "message": {
			const speakerName = entry.botId ? bots.get(entry.botId)?.name : undefined;
			const isUser = entry.role === "user";
			const speaker = isUser ? "your" : (speakerName ?? botName ?? "bot");
			const pieces: Piece[] = isUser ? [{ text: entry.text }] : splitCards(entry.text);
			const first = pieces[0]!;
			// A reply that opens with a card shows it where the bubble would be, keeping the bubble's reactions and actions.
			const bare = "card" in first && !entry.quote;
			const prose = "text" in first ? first.text : "";
			const below = bare || "text" in first ? pieces.slice(1) : pieces;
			const words = pieces.map((piece) => ("text" in piece ? piece.text : "")).join("\n");
			const link = isUser || entry.streaming ? undefined : firstLink(words);
			// In a group, a bot's run of messages: its name over the first, its face beside the last.
			const author = !isUser && entry.botId ? bots.get(entry.botId) : undefined;
			const opens = place === "first" || place === "single";
			const closes = place === "last" || place === "single";
			return (
				<div
					className={`kb-entry kb-entry--message${isUser ? " kb-entry--user" : ""}${opens ? " kb-entry--opens" : ""}${author ? " kb-entry--authored" : ""}`}
					role="article"
					data-ref="row"
					data-entry={entry.id}
				>
					{replyText && (
						<button
							type="button"
							className="kb-reply-quote"
							aria-label="Jump to replied message"
							data-ref="reply-quote"
							onClick={() =>
								document
									.querySelector(`[data-entry="${CSS.escape(entry.replyTo ?? "")}"]`)
									?.scrollIntoView({ block: "center" })
							}
						>
							<span className="kb-reply-quote__label">{previewLine(replyText, 300)}</span>
						</button>
					)}
					{/* The exchange (read only) names both bots in its header, so its runs show faces alone, as the reference does. */}
					{author && opens && !readOnly && (
						<button
							type="button"
							className="kb-author"
							data-color={author.avatar.color}
							onClick={() => navigate({ name: "bot", botId: author.id, pane: "closed" })}
						>
							<span className="kb-author__name">{author.name}</span>
						</button>
					)}
					<div className="kb-bubble-row">
						{author && closes && (
							<span className="kb-author__avatar" aria-hidden="true">
								<BotAvatarView
									shape={author.avatar.shape}
									color={author.avatar.color}
									size={22}
									isInteractive={false}
									isFollowingPointer={false}
								/>
							</span>
						)}
						<div
							className={`kb-bubble${BUBBLE_PLACE[place]}${bare ? " kb-bubble--bare" : ""}`}
							data-ref="message"
							data-bot-color={isUser ? bots.get(botId ?? "")?.avatar.color : undefined}
							data-streaming={entry.streaming ? "" : undefined}
						>
							<span className="kb-visually-hidden">{isUser ? "You" : (speakerName ?? botName ?? "Bot")}</span>
							{entry.quote && <blockquote className="kb-bubble__quote">{entry.quote}</blockquote>}
							{bare ? (
								<AnswerCard card={(first as { card: AnswerCardData }).card} />
							) : (
								<Markdown className="kb-prose" text={prose} breaks={isUser} />
							)}
							{!readOnly && <Reactions entry={entry} onReact={(emoji) => actions.react(entry.id, emoji)} />}
							{entry.streaming && (
								<span data-testid="streaming" className="kb-typing" aria-label="Replying">
									<span />
									<span />
									<span />
								</span>
							)}
						</div>
						{!entry.streaming && !readOnly && <MessageActions entry={entry} speaker={speaker} handlers={actions} />}
					</div>
					{below.length > 0 && (
						<div className="kb-entry__pieces">
							{below.map((piece, index) => (
								<PieceView key={index} piece={piece} />
							))}
						</div>
					)}
					{entry.attachments && entry.attachments.length > 0 && (
						<FileList files={entry.attachments} caption={isUser ? undefined : entry.text} />
					)}
					{entry.tools && bots.get(entry.botId ?? botId ?? "")?.showTools && <ToolActivity tools={entry.tools} />}
					{link && <LinkPreview url={link} />}
					{time}
				</div>
			);
		}
		case "card":
			return (
				<div className="kb-entry kb-entry--card" data-ref="row" data-entry={entry.id} data-card={entry.card.type}>
					<CardView entry={entry} actions={actions} updatedBelow={updatedBelow} />
					{time}
				</div>
			);
		case "bot-message":
			return (
				<div className="kb-entry" data-ref="row" data-entry={entry.id}>
					<BotMessageRow run={run ?? [entry]} bots={bots} />
					{time}
				</div>
			);
		case "routine-run":
			return (
				<div className="kb-entry" data-ref="row" data-entry={entry.id}>
					<RoutineRunRow runs={runs ?? [entry]} botId={botId} />
					{time}
				</div>
			);
		case "turn":
			return (
				<div
					className="kb-entry"
					data-ref="row"
					data-entry={entry.id}
					data-testid={entry.outcome === "pass" ? "turn-passed" : undefined}
				>
					<div className="kb-event">
						<span className="kb-event__label">
							{bots.get(entry.botId)?.name ?? "A bot"}{" "}
							{entry.outcome === "pass" ? "had nothing to add" : "ran out of time"}
						</span>
					</div>
				</div>
			);
		case "event":
			return (
				<div className="kb-entry" data-ref="row" data-entry={entry.id}>
					<div className="kb-event" data-ref="system-event">
						<span className="kb-event__label" data-ref="system-event-label">
							{entry.text}
						</span>
						{entry.retry && actions.retry && (
							<Button size="sm" variant="secondary" onClick={() => actions.retry?.(entry.id)}>
								Try again
							</Button>
						)}
					</div>
					{time}
				</div>
			);
	}
}
