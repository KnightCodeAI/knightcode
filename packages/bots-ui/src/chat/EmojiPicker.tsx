// The full emoji picker behind a reaction's "More emoji": search, one section per group, the hovered emoji named below.
import { Search } from "../icons/index.ts";
import { useEffect, useMemo, useRef, useState } from "react";

interface Emoji {
	unicode: string;
	label: string;
	tags?: string[];
}
interface Section {
	key: string;
	label: string;
	items: Emoji[];
}

/** Groups in picker order; "components" (skin tones, hair) and ungrouped symbols are left out. */
const SKIPPED_GROUPS = new Set(["component"]);

let loaded: Promise<Section[]> | undefined;
/** The emoji data is about half a megabyte, so it loads the first time a picker opens. */
function loadSections(): Promise<Section[]> {
	loaded ??= Promise.all([import("emojibase-data/en/compact.json"), import("emojibase-data/en/messages.json")]).then(
		([compact, messages]) => {
			const sections: Section[] = [];
			for (const group of messages.default.groups) {
				if (SKIPPED_GROUPS.has(group.key)) continue;
				const items = compact.default.filter((emoji) => emoji.group === group.order);
				sections.push({
					key: group.key,
					label: group.message.charAt(0).toUpperCase() + group.message.slice(1),
					items,
				});
			}
			return sections;
		},
	);
	return loaded;
}

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

export interface EmojiPickerProps {
	onPick: (emoji: string) => void;
	/** Right-click toggles an emoji in the quick row. */
	onPin: (emoji: string) => void;
}

export function EmojiPicker({ onPick, onPin }: EmojiPickerProps) {
	const [sections, setSections] = useState<Section[]>([]);
	const [query, setQuery] = useState("");
	const [active, setActive] = useState<Emoji>();
	const search = useRef<HTMLInputElement>(null);
	useEffect(() => {
		let live = true;
		void loadSections().then((all) => live && setSections(all));
		return () => {
			live = false;
		};
	}, []);
	useEffect(() => search.current?.focus(), []);
	const shown = useMemo(() => {
		const needle = query.trim().toLowerCase();
		if (!needle) return sections;
		return sections
			.map((section) => ({
				...section,
				items: section.items.filter(
					(emoji) => emoji.label.includes(needle) || emoji.tags?.some((tag) => tag.includes(needle)),
				),
			}))
			.filter((section) => section.items.length > 0);
	}, [sections, query]);
	const current = active ?? shown[0]?.items[0];
	return (
		<div className="kb-emoji-picker" role="dialog" aria-label="Choose an emoji" data-ref="emoji-picker">
			<div className="kb-emoji-picker__head">
				<label className="kb-emoji-picker__search">
					<Search size={14} strokeWidth={1.75} aria-hidden />
					<input
						ref={search}
						type="text"
						aria-label="Search emoji"
						placeholder="Search emoji"
						value={query}
						onChange={(event) => setQuery(event.target.value)}
					/>
				</label>
			</div>
			<div className="kb-emoji-picker__results" role="listbox" aria-label="Emoji">
				{shown.map((section) => (
					<section key={section.key} className="kb-emoji-picker__section">
						<h3 className="kb-emoji-picker__label">{section.label}</h3>
						<div className="kb-emoji-picker__grid" role="presentation">
							{section.items.map((emoji) => (
								<button
									key={emoji.unicode}
									type="button"
									role="option"
									aria-selected={current === emoji}
									aria-label={sentence(emoji.label)}
									className="kb-emoji-cell"
									onClick={() => onPick(emoji.unicode)}
									onPointerEnter={() => setActive(emoji)}
									onFocus={() => setActive(emoji)}
									onContextMenu={(event) => {
										event.preventDefault();
										onPin(emoji.unicode);
									}}
								>
									{emoji.unicode}
								</button>
							))}
						</div>
					</section>
				))}
			</div>
			<div className="kb-emoji-picker__foot">
				{current && (
					<>
						<span className="kb-emoji-picker__glyph">{current.unicode}</span>
						<span className="kb-emoji-picker__name">{sentence(current.label)}</span>
					</>
				)}
				<span className="kb-emoji-picker__hint">Right-click to pin</span>
			</div>
		</div>
	);
}
