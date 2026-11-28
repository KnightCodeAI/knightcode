// Chart pictures: the chart's SVG drawn to a PNG with resvg (its WebAssembly build), in the app's own font. Copied from
// the Worker's charts/render.ts; its edge changed from the Worker's bundled wasm and font imports to the same files
// read from the installed packages once per process.
import { answerCardsAsText } from "@knightcode/bots-protocol";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import {
	chartSvg,
	chartText,
	chartTitle,
	drawable,
	extractCharts,
	type OutboundImage,
} from "@knightcode/bots-core/channels";
import { initWasm, Resvg } from "@resvg/resvg-wasm";
import type { ChartSpec } from "@knightcode/bots-protocol";

const CHARTS_MAX = 6;
const FONTS = ["latin-400", "latin-600", "latin-ext-400", "cyrillic-400"].map(
	(face) => `@fontsource/libre-franklin/files/libre-franklin-${face}-normal.woff2`,
);

const resolve = createRequire(import.meta.url).resolve;
let ready: Promise<Uint8Array[]> | undefined;

/** The wasm started and the fonts read, once per process. */
const load = () =>
	(ready ??= (async () => {
		await initWasm(await readFile(resolve("@resvg/resvg-wasm/index_bg.wasm")));
		return Promise.all(FONTS.map(async (font) => new Uint8Array(await readFile(resolve(font)))));
	})());

/** The chart as a PNG, twice the SVG's size so it stays sharp on a phone. */
export async function chartPng(spec: ChartSpec): Promise<Uint8Array> {
	const fontBuffers = await load();
	const resvg = new Resvg(chartSvg(spec), {
		font: { fontBuffers, defaultFontFamily: "Libre Franklin", sansSerifFamily: "Libre Franklin" },
		fitTo: { mode: "zoom", value: 2 },
	});
	try {
		const image = resvg.render();
		try {
			return image.asPng();
		} finally {
			image.free();
		}
	} finally {
		resvg.free();
	}
}

/**
 * A reply for a chat app that cannot draw charts: each chart block becomes a picture, or its data as text when it
 * cannot be drawn (another script's letters, too many charts, a failed render). `named`: the text says "[Chart: …]"
 * where a picture stood, for email, whose pictures are attachments; a chat app shows the picture with its title.
 */
export async function replyWithCharts(reply: string, named = true): Promise<{ text: string; images: OutboundImage[] }> {
	// Answer cards go as their text: a chat app has no card to draw.
	const text = answerCardsAsText(reply);
	const marks: string[] = [];
	const found = extractCharts(text, (index) => (marks[index] = `\u0000chart${index}\u0000`));
	const images: OutboundImage[] = [];
	let out = found.text;
	for (const [index, spec] of found.charts.entries()) {
		let png: Uint8Array | undefined;
		if (images.length < CHARTS_MAX && drawable(spec))
			png = await chartPng(spec).catch((error: unknown) => {
				console.error("chart", error);
				return undefined;
			});
		if (png)
			images.push({ name: `chart-${images.length + 1}.png`, png, alt: chartTitle(spec), fallback: chartText(spec) });
		out = out.replace(marks[index]!, png ? (named ? `[Chart: ${chartTitle(spec)}]` : "") : chartText(spec));
	}
	return { text: named ? out : out.replace(/\n{3,}/g, "\n\n").trim(), images };
}
