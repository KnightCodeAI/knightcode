// A reply's table copied as Markdown (aligned columns, alignment kept) or CSV (plain text, quoted where needed, and
// never a cell a spreadsheet would run as a formula); code blocks and tables render with their copy buttons.
import { lexer, type Tokens } from "marked";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { tableCsv, tableMarkdown } from "../src/chat/rich/copy-text.ts";
import { Markdown } from "../src/chat/rich/Markdown.tsx";

const table = (text: string) => lexer(text, { gfm: true }).find((token) => token.type === "table") as Tokens.Table;

const SOURCE = [
	"| Name | Price | Note |",
	"| :--- | ---: | :-: |",
	'| **Tea**, green | 4.50 | says "hi" |',
	"| `Cake` | -3 | =SUM(A1:A2) |",
].join("\n");

describe("copying a table", () => {
	it("as Markdown, padded to the widest cell with each column's alignment", () => {
		expect(tableMarkdown(table(SOURCE)).split("\n")).toEqual([
			"| Name           | Price | Note        |",
			"| :------------- | ----: | :---------: |",
			'| **Tea**, green | 4.50  | says "hi"   |',
			"| `Cake`         | -3    | =SUM(A1:A2) |",
		]);
	});

	it("as CSV of what a reader sees, quoting commas and quotes, keeping negative numbers and defusing formulas", () => {
		expect(tableCsv(table(SOURCE)).split("\r\n")).toEqual([
			"Name,Price,Note",
			'"Tea, green",4.50,"says ""hi"""',
			"Cake,-3,'=SUM(A1:A2)",
		]);
		expect(tableCsv(table("| a |\n| - |\n| -rm |\n| @me |\n| 5% |"))).toBe("a\r\n'-rm\r\n'@me\r\n5%");
	});

	it("shows Copy on code blocks with their language, and both copy buttons under a table", () => {
		const code = renderToStaticMarkup(createElement(Markdown, { text: "```ts\nconst a = 1;\n```" }));
		expect(code).toContain('<span class="kb-codeblock__lang">ts</span>');
		expect(code).toContain(">Copy</span>");
		const tableHtml = renderToStaticMarkup(createElement(Markdown, { text: SOURCE }));
		expect(tableHtml).toContain("Copy as Markdown");
		expect(tableHtml).toContain("Copy as CSV");
		expect(tableHtml).toContain('style="text-align:right"');
	});
});
