// Chart pictures: the chart's SVG drawn to a PNG in the Worker with resvg (a WebAssembly build of the Rust renderer),
// in the app's own font. The wasm module and the font files are bundled; nothing is fetched.
import type { ChartSpec } from "@knightcode/bots-protocol";
import cyrillic from "@fontsource/libre-franklin/files/libre-franklin-cyrillic-400-normal.woff2";
import latin from "@fontsource/libre-franklin/files/libre-franklin-latin-400-normal.woff2";
import latinBold from "@fontsource/libre-franklin/files/libre-franklin-latin-600-normal.woff2";
import latinExt from "@fontsource/libre-franklin/files/libre-franklin-latin-ext-400-normal.woff2";
import { initWasm, Resvg } from "@resvg/resvg-wasm";
import wasm from "@resvg/resvg-wasm/index_bg.wasm";
import { chartSvg, chartText, chartTitle, drawable, extractCharts } from "./chart-svg.ts";

/** A picture to send with a message, and the text to send in its place where the picture cannot go. */
export interface OutboundImage {
	name: string;
	png: Uint8Array;
	/** What it shows, as a caption. */
	alt: string;
	fallback: string;
}

const CHARTS_MAX = 6;
let ready: Promise<void> | undefined;

/** The chart as a PNG, twice the SVG's size so it stays sharp on a phone. */
export async function chartPng(spec: ChartSpec): Promise<Uint8Array> {
	ready ??= initWasm(wasm);
	await ready;
	const resvg = new Resvg(chartSvg(spec), {
		font: { fontBuffers: [latin, latinBold, latinExt, cyrillic].map((font) => new Uint8Array(font)), defaultFontFamily: "Libre Franklin", sansSerifFamily: "Libre Franklin" },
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
export async function replyWithCharts(text: string, named = true): Promise<{ text: string; images: OutboundImage[] }> {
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
		if (png) images.push({ name: `chart-${images.length + 1}.png`, png, alt: chartTitle(spec), fallback: chartText(spec) });
		out = out.replace(marks[index]!, png ? (named ? `[Chart: ${chartTitle(spec)}]` : "") : chartText(spec));
	}
	return { text: named ? out : out.replace(/\n{3,}/g, "\n\n").trim(), images };
}
