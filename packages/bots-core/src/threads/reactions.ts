// The owner's reactions to messages: one emoji toggles their own reaction on or off. Copied from the Worker's
// BotObject.react and account state's react.

/** Reactions by entry id, as the view shows them. */
export type Reactions = Record<string, { emoji: string; count: number; mine: boolean }[]>;

/** `reactions` with the owner's `emoji` on `entryId` toggled. */
export function toggleReaction(reactions: Reactions, entryId: string, emoji: string): Reactions {
	const list = (reactions[entryId] ?? []).map((reaction) => ({ ...reaction }));
	const existing = list.find((reaction) => reaction.emoji === emoji);
	if (!existing) list.push({ emoji, count: 1, mine: true });
	else if (existing.mine) Object.assign(existing, { count: existing.count - 1, mine: false });
	else Object.assign(existing, { count: existing.count + 1, mine: true });
	return { ...reactions, [entryId]: list.filter((reaction) => reaction.count > 0) };
}
