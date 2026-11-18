// One plain line for previews: markdown marks gone, a chart block named by its title instead of its JSON.
import { expect, it } from "vitest";
import { previewLine } from "../src/index.ts";

it("reads a chart block as its title, and the rest as plain words", () => {
	const reply =
		'Here you go:\n\n```chart\n{"kind":"bar","title":"Fruit sales","labels":["a"],"series":[{"name":"n","values":[1]}]}\n```\n\nApples **lead**.';
	expect(previewLine(reply)).toBe("Here you go: Chart: Fruit sales Apples lead.");
	expect(previewLine('```chart\n{"kind":"pie","labels":[],"series":[]}\n```')).toBe("Chart: untitled");
	expect(previewLine("See [the docs](https://x.test) and `code`.")).toBe("See the docs and code.");
});

it("reads a table as its cells, without the pipes and the divider row", () => {
	const table = "| URL | Title |\n|---|:---:|\n| https://example.com | Example Domain |";
	expect(previewLine(table)).toBe("URL · Title https://example.com · Example Domain");
});
