/** A message as one plain line (the sidebar's preview, the reply strip): no markdown marks, links reduced to their text. */
export function previewLine(text: string, max = 200): string {
	return text
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/^\s{0,3}(?:#{1,6}|>|[-*+]|\d+[.)])\s+/gm, "")
		.replace(/\*\*|__|~~|`/g, "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, max);
}
