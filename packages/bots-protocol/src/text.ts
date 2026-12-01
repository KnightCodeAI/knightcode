import { answerCardsAsText } from "./answer-card.ts";
/**
 * A message as one plain line (the sidebar's preview, the reply strip): no markdown marks, links reduced to their text,
 * a chart block reduced to its title.
 */
export function previewLine(text: string, max = 200): string {
	return (
		// An answer card reads as its words, never as its JSON.
		answerCardsAsText(text)
			.replace(
				/```chart[^\n]*\n([\s\S]*?)```/g,
				(_, spec: string) => `Chart: ${/"title"\s*:\s*"([^"]*)"/.exec(spec)?.[1] ?? "untitled"} `,
			)
			.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
			// A table reads as its cells: no divider rows, no pipes.
			.replace(/^[ \t]*\|?(?:[ \t]*:?-{3,}:?[ \t]*\|)+[ \t]*:?-*:?[ \t]*$/gm, "")
			.replace(/^[ \t]*\|(.*)\|[ \t]*$/gm, (_, row: string) =>
				row
					.split("|")
					.map((cell) => cell.trim())
					.filter(Boolean)
					.join(" · "),
			)
			.replace(/^\s{0,3}(?:#{1,6}|>|[-*+]|\d+[.)])\s+/gm, "")
			.replace(/\*\*|__|~~|`/g, "")
			.replace(/\s+/g, " ")
			.trim()
			.slice(0, max)
	);
}
