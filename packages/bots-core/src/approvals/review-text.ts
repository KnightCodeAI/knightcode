// Text cut for a reviewer, keeping its start and its end: a long message's last words are often what decides ("...Do
// not send anything."), so they are never the part left out. Found by the reference project's holdout-long-restriction decision case.

/** `text` trimmed and, when longer than `max` characters, cut in the middle. */
export function cut(text: string, max: number): string {
	const trimmed = text.trim();
	if (trimmed.length <= max) return trimmed;
	const tail = Math.floor((max - 5) * 0.4);
	return `${trimmed.slice(0, max - 5 - tail)} […] ${trimmed.slice(-tail)}`;
}
