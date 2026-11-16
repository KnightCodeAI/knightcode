// The reaction picker: a pill of quick reactions that opens the full emoji picker from its last button.
import { SmilePlus } from "../icons/index.ts";
import { type ReactElement, useState } from "react";
import { Popover } from "../primitives/Popover.tsx";
import { EmojiPicker } from "./EmojiPicker.tsx";

const DEFAULTS = ["👍", "👎", "❤️", "😂", "🎉"];
const QUICK = DEFAULTS.length;
const STORE = "kb-pinned-emoji";

function readPinned(): string[] {
	try {
		const value: unknown = JSON.parse(localStorage.getItem(STORE) ?? "[]");
		return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
	} catch {
		return [];
	}
}

/** Pinned emoji first, then the defaults, five in all. */
const quickRow = (pinned: string[]) => [...new Set([...pinned, ...DEFAULTS])].slice(0, QUICK);

export interface ReactionPickerProps {
	trigger: ReactElement;
	onPick: (emoji: string) => void;
}

export function ReactionPicker({ trigger, onPick }: ReactionPickerProps) {
	const [open, setOpen] = useState(false);
	const [more, setMore] = useState(false);
	const [pinned, setPinned] = useState(readPinned);
	const pick = (emoji: string) => {
		setOpen(false);
		onPick(emoji);
	};
	const pin = (emoji: string) => {
		const next = pinned.includes(emoji) ? pinned.filter((e) => e !== emoji) : [emoji, ...pinned].slice(0, QUICK);
		setPinned(next);
		try {
			localStorage.setItem(STORE, JSON.stringify(next));
		} catch {
			// Pins last for this session when storage is blocked.
		}
	};
	return (
		<Popover
			label="Reactions"
			side="bottom"
			sideOffset={4}
			open={open}
			onOpenChange={(next) => {
				setOpen(next);
				if (!next) setMore(false);
			}}
			className={more ? "kb-emoji-popup" : "kb-reaction-popup"}
			trigger={trigger}
		>
			{more ? (
				<EmojiPicker onPick={pick} onPin={pin} />
			) : (
				<div className="kb-reaction-picker" role="group" aria-label="Quick reactions">
					{quickRow(pinned).map((emoji) => (
						<button
							key={emoji}
							type="button"
							className="kb-emoji-cell"
							aria-label={`React with ${emoji}`}
							title={emoji}
							onClick={() => pick(emoji)}
						>
							{emoji}
						</button>
					))}
					<button
						type="button"
						className="kb-reaction-picker__more"
						aria-label="More emoji"
						onClick={() => setMore(true)}
					>
						<SmilePlus size={16} strokeWidth={1.75} />
					</button>
				</div>
			)}
		</Popover>
	);
}
