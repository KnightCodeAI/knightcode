// A reply's table as text to paste elsewhere: Markdown (as written, aligned columns) or CSV (plain text cells,
// quoted where needed). The CSV keeps a spreadsheet from running a cell as a formula: bots quote web pages, and a cell
// that starts with "=" would otherwise run when pasted into one.
import type { Token, Tokens } from "marked";

/** A cell's text without Markdown: what a reader sees. */
export function plainText(tokens: Token[] | undefined): string {
	return (tokens ?? [])
		.map((token) => {
			if ("tokens" in token && Array.isArray(token.tokens) && token.tokens.length) return plainText(token.tokens);
			if (token.type === "br") return " ";
			if (token.type === "escape" || token.type === "codespan" || token.type === "text") return decode(token.text);
			return "raw" in token ? token.raw : "";
		})
		.join("");
}

/** The table as a Markdown table, each column padded to its widest cell. */
export function tableMarkdown(table: Tokens.Table): string {
	const header = table.header.map((cell) => cell.text.trim());
	const rows = table.rows.map((row) => row.map((cell) => cell.text.trim()));
	const widths = header.map((cell, i) => Math.max(3, cell.length, ...rows.map((row) => (row[i] ?? "").length)));
	const line = (cells: string[]) => `| ${widths.map((width, i) => (cells[i] ?? "").padEnd(width)).join(" | ")} |`;
	const rule = widths.map((width, i) => {
		const align = table.align[i];
		const dashes = "-".repeat(width - (align === "center" ? 2 : align ? 1 : 0));
		return align === "center"
			? `:${dashes}:`
			: align === "left"
				? `:${dashes}`
				: align === "right"
					? `${dashes}:`
					: dashes;
	});
	return [line(header), `| ${rule.join(" | ")} |`, ...rows.map(line)].join("\n");
}

/** The table as CSV (RFC 4180), cells as plain text. */
export function tableCsv(table: Tokens.Table): string {
	const rows = [table.header, ...table.rows].map((row) => row.map((cell) => csvCell(plainText(cell.tokens).trim())));
	return rows.map((row) => row.join(",")).join("\r\n");
}

function csvCell(text: string): string {
	// A cell a spreadsheet would run as a formula starts with a quote mark instead; a negative number stays a number.
	const safe = /^[=+@\t\r]/.test(text) || (/^-/.test(text) && !/^-\d[\d.,]*%?$/.test(text)) ? `'${text}` : text;
	return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

// marked escapes these in text tokens.
const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };
function decode(text: string): string {
	return text.replace(/&(amp|lt|gt|quot|#39);/g, (entity) => ENTITIES[entity] ?? entity);
}
