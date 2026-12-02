// A thread's transcript: day stamps and rows, scrolled to the latest entry as it grows.
import type { ReactNode, RefObject } from "react";
import type { Bot, ConversationView } from "@knightcode/bots-protocol";
import { useLayoutEffect, useMemo, useRef } from "react";
import { BotAvatar } from "../avatar/BotAvatar.tsx";
import { ErrorBoundary } from "../primitives/ErrorBoundary.tsx";
import { formatStamp, layoutEntries } from "./layout.ts";
import { type ChatActions, Message } from "./Message.tsx";
import { SelectionQuote } from "./SelectionQuote.tsx";

export interface TranscriptProps {
	view: ConversationView | undefined;
	bots: ReadonlyMap<string, Bot>;
	botId?: string;
	botName?: string;
	actions: ChatActions;
	/** An entry to open at (from an inbox, catch-up or search link): scrolled to the middle and highlighted once. */
	focus?: string | null;
	/** What follows the last row inside the scroll, such as the bot's activity line while it works. */
	tail?: ReactNode;
	/** The scrolling element, for a jump to the latest entry from outside. */
	scrollerRef?: RefObject<HTMLDivElement | null>;
	/** Called as the reader scrolls to or away from the bottom. */
	onAtBottom?: (atBottom: boolean) => void;
}

/**
 * Whether a reader was at the bottom of the content as it was before an update (within 40 px), so the update should
 * keep them there. Measured at the update, so a scroll the browser has not yet reported cannot be overridden.
 */
export function stayPinned(previousScrollHeight: number, scrollTop: number, clientHeight: number): boolean {
	return previousScrollHeight - scrollTop - clientHeight < 40;
}

/** The scrolling transcript. Stays pinned to the bottom unless the reader scrolled up. */
export function Transcript({
	view,
	bots,
	botId,
	botName,
	actions,
	focus,
	tail,
	scrollerRef,
	onAtBottom,
}: TranscriptProps) {
	const ownScroller = useRef<HTMLDivElement>(null);
	const scroller = scrollerRef ?? ownScroller;
	const pinned = useRef(true);
	const previousHeight = useRef(0);
	const focused = useRef<string | null | undefined>(undefined);
	const rows = useMemo(() => layoutEntries(view?.entries ?? []), [view?.entries]);
	const texts = useMemo(
		() =>
			new Map(
				(view?.entries ?? []).flatMap((entry) => (entry.kind === "message" ? [[entry.id, entry.text] as const] : [])),
			),
		[view?.entries],
	);
	// Page cards with a newer card for the same page further down.
	const updatedBelow = useMemo(() => {
		const seen = new Set<string>();
		const older = new Set<string>();
		for (const entry of [...(view?.entries ?? [])].reverse()) {
			if (entry.kind !== "card" || entry.card.type !== "page") continue;
			if (seen.has(entry.card.pageId)) older.add(entry.id);
			seen.add(entry.card.pageId);
		}
		return older;
	}, [view?.entries]);
	useLayoutEffect(() => {
		const el = scroller.current;
		if (!el) return;
		if (focus && focused.current !== focus) {
			const target = el.querySelector(`[data-entry="${CSS.escape(focus)}"]`);
			if (target) {
				focused.current = focus;
				pinned.current = false;
				target.setAttribute("data-highlighted", "");
				target.scrollIntoView({ block: "center" });
				previousHeight.current = el.scrollHeight;
				return;
			}
		}
		// The first view lands at the bottom; later ones follow only a reader who was at the bottom of the old content.
		if (previousHeight.current > 0) pinned.current = stayPinned(previousHeight.current, el.scrollTop, el.clientHeight);
		if (pinned.current) el.scrollTop = el.scrollHeight;
		previousHeight.current = el.scrollHeight;
	}, [view]);
	return (
		<div
			ref={scroller}
			className="kb-transcript"
			role="log"
			aria-label="Conversation transcript"
			data-ref="transcript"
			onScroll={(event) => {
				const el = event.currentTarget;
				pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
				onAtBottom?.(pinned.current);
			}}
		>
			<div className="kb-transcript__inner">
				{view && rows.length === 0 && (
					<EmptyThread bot={botId ? bots.get(botId) : undefined} name={botName} onPick={actions.draft} />
				)}
				{rows.map((row) =>
					row.kind === "day" ? (
						<div key={row.key} className="kb-entry">
							<div className="kb-day">
								<time data-ref="day-stamp" dateTime={new Date(row.at).toISOString()}>
									{formatStamp(row.at)}
								</time>
							</div>
						</div>
					) : (
						<ErrorBoundary
							key={row.key}
							fallback={<p className="kb-entry kb-settings__hint">This message could not be shown.</p>}
						>
							<Message
								entry={row.entry}
								place={row.place}
								bots={bots}
								botId={botId}
								botName={botName}
								actions={actions}
								replyText={row.entry.kind === "message" && row.entry.replyTo ? texts.get(row.entry.replyTo) : undefined}
								updatedBelow={updatedBelow.has(row.entry.id)}
								run={row.run}
							/>
						</ErrorBoundary>
					),
				)}
				{tail}
			</div>
			<SelectionQuote scroller={scroller} onQuote={actions.quote} />
		</div>
	);
}

/** What a new chat offers to start from: the bot's own example tasks, or general ones that fit what it can do. */
export function firstTasks(bot: Bot): string[] {
	if (bot.starters?.length) return bot.starters;
	return [
		"What can you help me with?",
		bot.computerAccess ? "Open this page and give me the main points:" : "Help me write a short email to:",
		"Every Friday at 4pm, remind me to review my week",
	];
}

/** A thread with nothing in it yet: who is on the other end, what it is for, and tasks to start from. */
function EmptyThread({
	bot,
	name,
	onPick,
}: {
	bot: Bot | undefined;
	name: string | undefined;
	onPick: ((text: string) => void) | undefined;
}) {
	const tasks = bot && onPick && !bot.archived ? firstTasks(bot) : [];
	return (
		<div className="kb-transcript__empty" data-ref="transcript-empty">
			{bot && <BotAvatar bot={bot} size={56} />}
			<p className="kb-transcript__empty-title">{name ? `Start a chat with ${name}` : "Start the conversation"}</p>
			<p className="kb-transcript__empty-hint">
				{bot?.purpose.trim() || "Ask a question, or hand over a task to work on."}
			</p>
			{tasks.length > 0 && (
				<ul className="kb-starters" aria-label="Things to ask">
					{tasks.map((task) => (
						<li key={task}>
							<button type="button" className="kb-starter" onClick={() => onPick?.(task)}>
								{task}
							</button>
						</li>
					))}
				</ul>
			)}
		</div>
	);
}
