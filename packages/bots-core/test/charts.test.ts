// Chart blocks: the spec read from a reply, its SVG, and the shape the bot is told to write. From the Worker's
// charts.test.ts (its pure cases), unchanged apart from the imports; the PNG and the chat apps' cases are bots-adapters'
// charts.test.ts and bots-api's channels.test.ts.
import { expect, it } from "vitest";
import { abilitiesText } from "../src/bots/agent.ts";
import { chartSvg, chartText, drawable, extractCharts, parseChart } from "../src/channels/chart-svg.ts";

const bar = {
	kind: "bar" as const,
	title: "Sales",
	labels: ["Jan", "Feb"],
	series: [{ name: "Units", values: [3, 5] }],
};
const block = (spec: unknown) => `\`\`\`chart\n${JSON.stringify(spec)}\n\`\`\``;

it("reads a chart block, and leaves anything else alone", () => {
	expect(parseChart(JSON.stringify(bar))).toEqual(bar);
	expect(parseChart("not json")).toBeUndefined();
	expect(parseChart(JSON.stringify({ ...bar, kind: "radar" }))).toBeUndefined();
	expect(parseChart(JSON.stringify({ ...bar, series: [{ name: "Units", values: [1, "2"] }] }))).toBeUndefined();
	expect(
		parseChart(JSON.stringify({ ...bar, labels: Array.from({ length: 61 }, (_unused, index) => String(index)) })),
	).toBeUndefined();
	const found = extractCharts(
		`Before\n\n${block(bar)}\n\nAfter\n\n\`\`\`chart\nnope\n\`\`\`\n\n\`\`\`js\nlet a = 1;\n\`\`\``,
		(index) => `<chart ${index}>`,
	);
	expect(found.charts).toEqual([bar]);
	expect(found.text).toBe("Before\n\n<chart 0>\n\nAfter\n\n```chart\nnope\n```\n\n```js\nlet a = 1;\n```");
	expect(chartText(bar)).toBe("Sales\nJan: 3\nFeb: 5");
	expect(
		chartText({
			kind: "line",
			labels: ["Q1"],
			series: [
				{ name: "A", values: [1.234] },
				{ name: "B", values: [2] },
			],
		}),
	).toBe("A, B\nQ1: A 1.23, B 2");
});

it("draws only text the fonts hold, and never lets a label become markup", () => {
	expect(drawable(bar)).toBe(true);
	expect(drawable({ ...bar, title: "Ventas – año €/₹", labels: ["Январь", "Février"] })).toBe(true);
	expect(drawable({ ...bar, labels: ["जनवरी", "Feb"] })).toBe(false);
	expect(drawable({ ...bar, title: "売上" })).toBe(false);
	const svg = chartSvg({ ...bar, title: '<script>alert("x")</script>', labels: ["a&b", "c'd"] });
	expect(svg).not.toContain("<script");
	expect(svg).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
	expect(svg).toContain("a&amp;b");
	// Every kind draws, with a legend for several series and for a pie's slices.
	for (const kind of ["bar", "line", "area", "pie"] as const) {
		const drawn = chartSvg({
			kind,
			labels: ["A", "B", "C"],
			series: [
				{ name: "One", values: [1, 2, 3] },
				{ name: "Two", values: [3, 0, 1] },
			],
		});
		expect(drawn).toMatch(/^<svg xmlns="http:\/\/www.w3.org\/2000\/svg" width="560" height="\d+"/);
		expect(drawn).not.toMatch(/NaN|undefined|Infinity/);
		expect(drawn).toContain(kind === "pie" ? "A: 1" : ">One<");
	}
	expect(chartSvg({ kind: "pie", labels: ["All"], series: [{ name: "x", values: [7] }] })).toContain("<circle");
	expect(chartSvg({ kind: "line", labels: ["Only"], series: [{ name: "x", values: [0] }] })).not.toMatch(
		/NaN|Infinity/,
	);
});

const size = (png: Uint8Array) => {
	const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
	return { signature: [...png.subarray(0, 4)], width: view.getUint32(16), height: view.getUint32(20) };
};

it("tells the bot the chart block's shape, and that shape is one the app draws", () => {
	const line = abilitiesText(false)
		.split("\n")
		.find((text) => text.includes("```chart"))!;
	const json = line
		.slice(line.indexOf("{"), line.lastIndexOf("}") + 1)
		.replace('"bar"|"line"|"area"|"pie"', '"bar"')
		.replaceAll("…", "x");
	const spec = parseChart(json);
	expect(spec).toMatchObject({ kind: "bar", labels: ["x"], series: [{ name: "x", values: [1, 2] }] });
});
