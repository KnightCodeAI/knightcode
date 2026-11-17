/**
 * A message as one plain line (the sidebar's preview, the reply strip): no markdown marks, links reduced to their text,
 * a chart block reduced to its title.
 */
export function previewLine(text: string, max = 200): string {
	return text
		.replace(
			/```chart[^\n]*\n([\s\S]*?)```/g,
			(_, spec: string) => `Chart: ${/"title"\s*:\s*"([^"]*)"/.exec(spec)?.[1] ?? "untitled"} `,
		)
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/^\s{0,3}(?:#{1,6}|>|[-*+]|\d+[.)])\s+/gm, "")
		.replace(/\*\*|__|~~|`/g, "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, max);
}
