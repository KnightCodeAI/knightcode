// A message's hover toolbar (react, reply, more) and its reactions.
import type { Entry } from "@knightcode/bots-protocol";
import { Copy, MoreHorizontal, Pin, PinOff, Quote, Reply, SmilePlus } from "../icons/index.ts";
import { useState } from "react";
import { Menu, MenuItem } from "../primitives/Menu.tsx";
import { Tooltip } from "../primitives/Tooltip.tsx";
import { ReactionPicker } from "./ReactionPicker.tsx";

type MessageEntry = Extract<Entry, { kind: "message" }>;

export interface MessageActionHandlers {
	react: (entryId: string, emoji: string) => void;
	reply: (entry: MessageEntry) => void;
	quote: (text: string) => void;
	/** Pins or unpins a message (a bot's own chat only), and whether it is pinned. */
	pin?: (entry: MessageEntry, pinned: boolean) => void;
	pinned?: (entryId: string) => boolean;
}

/** Appears beside the bubble on hover or keyboard focus. */
export function MessageActions({
	entry,
	speaker,
	handlers,
}: {
	entry: MessageEntry;
	speaker: string;
	handlers: MessageActionHandlers;
}) {
	const selectionIn = () => {
		const selection = window.getSelection();
		const text = selection?.toString().trim();
		const node = selection?.anchorNode;
		const bubble = node
			? (node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement)?.closest(
					`[data-entry="${entry.id}"]`,
				)
			: null;
		return text && bubble ? text : undefined;
	};
	// Text selected in this bubble when the menu opens; without a selection, Quote takes the whole message.
	const [selected, setSelected] = useState<string>();
	return (
		<div
			className="kb-hover-actions"
			role="toolbar"
			aria-label={`Message actions for ${speaker} message`}
			data-ref="message-actions"
		>
			{/* Your own messages take no reaction (measured: reply and more only). */}
			{entry.role !== "user" && (
				<ReactionPicker
					onPick={(emoji) => handlers.react(entry.id, emoji)}
					trigger={
						<button type="button" className="kb-hover-actions__button" aria-label="Add reaction">
							<SmilePlus size={14} strokeWidth={1.75} />
						</button>
					}
				/>
			)}
			<button
				type="button"
				className="kb-hover-actions__button"
				aria-label={`Reply to ${speaker} message`}
				onClick={() => handlers.reply(entry)}
			>
				<Reply size={14} strokeWidth={1.75} />
			</button>
			<Menu
				label="More message actions"
				align="end"
				onOpenChange={(open) => open && setSelected(selectionIn())}
				trigger={
					<button type="button" className="kb-hover-actions__button" aria-label="More message actions">
						<MoreHorizontal size={14} strokeWidth={1.75} />
					</button>
				}
			>
				<MenuItem icon={<Copy size={14} />} onSelect={() => void navigator.clipboard?.writeText(entry.text)}>
					Copy
				</MenuItem>
				{entry.requestId && (
					<MenuItem
						icon={<Copy size={14} />}
						onSelect={() => void navigator.clipboard?.writeText(entry.requestId ?? "")}
					>
						Copy request ID
					</MenuItem>
				)}
				<MenuItem icon={<Quote size={14} />} onSelect={() => handlers.quote(selected ?? entry.text)}>
					Quote
				</MenuItem>
				{handlers.pin &&
					(handlers.pinned?.(entry.id) ? (
						<MenuItem icon={<PinOff size={14} />} onSelect={() => handlers.pin?.(entry, false)}>
							Unpin
						</MenuItem>
					) : (
						<MenuItem icon={<Pin size={14} />} onSelect={() => handlers.pin?.(entry, true)}>
							Pin
						</MenuItem>
					))}
			</Menu>
		</div>
	);
}

/** Reaction pills, hung over the bubble's top corner; clicking one toggles your own. */
export function Reactions({ entry, onReact }: { entry: MessageEntry; onReact: (emoji: string) => void }) {
	if (!entry.reactions?.length) return null;
	return (
		<div className="kb-reactions">
			{entry.reactions.map((reaction) => (
				<Tooltip
					key={reaction.emoji}
					side="top"
					content={reaction.mine ? `You reacted with ${reaction.emoji}` : `Reacted with ${reaction.emoji}`}
				>
					<button
						type="button"
						className="kb-reaction"
						aria-pressed={reaction.mine}
						aria-label={`${reaction.mine ? "You reacted with" : "Reacted with"} ${reaction.emoji}. Toggle your ${reaction.emoji} reaction`}
						data-count={reaction.count}
						onClick={() => onReact(reaction.emoji)}
					>
						<span aria-hidden>{reaction.emoji}</span>
						<span className="kb-reaction__count">{reaction.count}</span>
					</button>
				</Tooltip>
			))}
		</div>
	);
}
