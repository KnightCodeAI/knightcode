// Copied from the Worker's charts/chart-svg.ts unchanged: chat apps and mail get a chart as a picture of this SVG.
// A bot's chart for chat apps that cannot draw one (Telegram, Slack, email). In the web app a ```chart block of JSON
// is drawn by the client; here the same declarative spec becomes an SVG picture (drawn like the client's, on a light
// card), or plain text when it cannot be drawn. Never code: only numbers and escaped text from the spec reach the SVG.
import type { ChartSpec } from "@knightcode/bots-protocol";

const KINDS = ["line", "bar", "area", "pie"];
const LABELS_MAX = 60;
const SERIES_MAX = 8;
const TEXT_MAX = 80;
/** The series colours of the app's own charts. */
const COLORS = ["#1884fc", "#f9670e", "#14c370", "#fb3499", "#905afb", "#13b8a3"];
const FONT = "Libre Franklin";

/** A chart spec from a block's text; undefined when it is not one, or is too big to draw. */
export function parseChart(source: string): ChartSpec | undefined {
	let value: Partial<ChartSpec>;
	try {
		value = JSON.parse(source) as Partial<ChartSpec>;
	} catch {
		return undefined;
	}
	if (
		!value ||
		typeof value !== "object" ||
		!KINDS.includes(value.kind ?? "") ||
		!Array.isArray(value.labels) ||
		!Array.isArray(value.series)
	)
		return undefined;
	if (
		value.labels.length === 0 ||
		value.labels.length > LABELS_MAX ||
		value.series.length === 0 ||
		value.series.length > SERIES_MAX
	)
		return undefined;
	const sound = value.series.every(
		(series) =>
			typeof series?.name === "string" &&
			Array.isArray(series.values) &&
			series.values.length <= LABELS_MAX &&
			series.values.every((n) => typeof n === "number" && Number.isFinite(n)),
	);
	if (!sound) return undefined;
	return {
		kind: value.kind as ChartSpec["kind"],
		...(typeof value.title === "string" && value.title.trim() ? { title: value.title.trim().slice(0, TEXT_MAX) } : {}),
		labels: value.labels.map((label) => String(label).slice(0, TEXT_MAX)),
		series: value.series.map((series) => ({ name: series.name.slice(0, TEXT_MAX), values: series.values })),
	};
}

const BLOCK = /```chart[^\n]*\n([\s\S]*?)```/g;

/**
 * The charts in a reply, and the reply with each chart block replaced by `mark(index, spec)`. Blocks that are not
 * charts stay as they are.
 */
export function extractCharts(
	text: string,
	mark: (index: number, spec: ChartSpec) => string,
): { text: string; charts: ChartSpec[] } {
	const charts: ChartSpec[] = [];
	const replaced = text.replace(BLOCK, (block, body: string) => {
		const spec = parseChart(body);
		if (!spec) return block;
		charts.push(spec);
		return mark(charts.length - 1, spec);
	});
	return { text: replaced.replace(/\n{3,}/g, "\n\n").trim(), charts };
}

export const chartTitle = (spec: ChartSpec) => spec.title ?? spec.series.map((series) => series.name).join(", ");

const number = (value: number) => (Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100));

/** The chart's data as lines of text, for where no picture can be shown. */
export function chartText(spec: ChartSpec): string {
	const lines = spec.labels.map((label, index) => {
		const values = spec.series
			.filter((series) => series.values[index] !== undefined)
			.map((series) =>
				spec.series.length > 1 ? `${series.name} ${number(series.values[index]!)}` : number(series.values[index]!),
			);
		return `${label}: ${values.join(", ")}`;
	});
	return [chartTitle(spec), ...lines].join("\n");
}

/**
 * Whether the bundled fonts hold every character of the chart's text: Latin (with accents), Cyrillic, and common
 * punctuation and currency signs. Text in another script would come out as empty boxes, so such a chart goes as text.
 * ponytail: two small subsets of one font; add a subset (and its range here) when another script matters.
 */
export function drawable(spec: ChartSpec): boolean {
	const text = [spec.title ?? "", ...spec.labels, ...spec.series.map((series) => series.name)].join("");
	for (const char of text) {
		const code = char.codePointAt(0)!;
		const covered =
			code <= 0x24f ||
			(code >= 0x400 && code <= 0x45f) ||
			(code >= 0x2010 && code <= 0x2027) ||
			(code >= 0x20a0 && code <= 0x20c0) ||
			code === 0x2122 ||
			code === 0x2212;
		if (!covered) return false;
	}
	return true;
}

const escape = (text: string) =>
	text.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[char]!);
const short = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const round = (value: number) => Math.round(value * 10) / 10;

function niceMax(value: number): number {
	if (value <= 0) return 1;
	const magnitude = 10 ** Math.floor(Math.log10(value));
	return Math.ceil(value / magnitude) * magnitude;
}

const W = 560;
const PLOT = { left: 56, right: 20, height: 200 };
const LEGEND_ROW = 20;

/** The legend's rows: each key placed left to right, wrapping when the row is full. */
function legend(names: string[], top: number): { svg: string; height: number } {
	if (names.length === 0) return { svg: "", height: 0 };
	let x = PLOT.left;
	let row = 0;
	const parts: string[] = [];
	for (const [index, name] of names.entries()) {
		const label = short(name, 28);
		// ponytail: width estimated at 6.6px a character, not measured; a legend of very wide letters may run close.
		const width = 18 + label.length * 6.6 + 14;
		if (x + width > W - PLOT.right && x > PLOT.left) {
			x = PLOT.left;
			row++;
		}
		const y = top + row * LEGEND_ROW;
		parts.push(
			`<rect x="${round(x)}" y="${y}" width="10" height="10" rx="2" fill="${COLORS[index % COLORS.length]}"/><text x="${round(x + 16)}" y="${y + 9}" font-size="12" fill="#444">${escape(label)}</text>`,
		);
		x += width;
	}
	return { svg: parts.join(""), height: (row + 1) * LEGEND_ROW + 6 };
}

/** The chart as an SVG document, 560 units wide; its height follows the title and the legend. */
export function chartSvg(spec: ChartSpec): string {
	const titleHeight = spec.title ? 34 : 12;
	const plotTop = titleHeight;
	const plotBottom = plotTop + PLOT.height;
	const plotWidth = W - PLOT.left - PLOT.right;
	const body: string[] = [];
	let keys: string[];

	if (spec.kind === "pie") {
		const values = (spec.series[0]?.values ?? []).map((value) => Math.max(0, value));
		const total = values.reduce((sum, value) => sum + value, 0) || 1;
		const cx = W / 2;
		const cy = plotTop + PLOT.height / 2;
		const r = PLOT.height / 2 - 6;
		let angle = -Math.PI / 2;
		for (const [index, value] of values.entries()) {
			const start = angle;
			angle += (value / total) * Math.PI * 2;
			const color = COLORS[index % COLORS.length];
			// A full circle cannot be drawn as one arc.
			if (value === total) body.push(`<circle cx="${cx}" cy="${cy}" r="${r}" fill="${color}"/>`);
			else if (value > 0)
				body.push(
					`<path d="M${cx},${cy} L${round(cx + r * Math.cos(start))},${round(cy + r * Math.sin(start))} A${r},${r} 0 ${angle - start > Math.PI ? 1 : 0} 1 ${round(cx + r * Math.cos(angle))},${round(cy + r * Math.sin(angle))} Z" fill="${color}" stroke="#fff" stroke-width="1"/>`,
				);
		}
		keys = values.map((value, index) => `${spec.labels[index] ?? index + 1}: ${number(value)}`);
	} else {
		const max = niceMax(Math.max(0, ...spec.series.flatMap((series) => series.values)));
		const step = plotWidth / Math.max(1, spec.labels.length);
		const y = (value: number) => plotBottom - (Math.max(0, value) / max) * PLOT.height;
		for (const tick of [0, max / 2, max]) {
			body.push(
				`<line x1="${PLOT.left}" x2="${W - PLOT.right}" y1="${round(y(tick))}" y2="${round(y(tick))}" stroke="#e7e7e7" stroke-width="1"/>`,
			);
			body.push(
				`<text x="${PLOT.left - 8}" y="${round(y(tick) + 4)}" font-size="11" fill="#6b6b6b" text-anchor="end">${escape(number(tick))}</text>`,
			);
		}
		// Only as many labels as fit side by side.
		const every = Math.max(1, Math.ceil((spec.labels.length * 58) / plotWidth));
		for (const [index, label] of spec.labels.entries())
			if (index % every === 0)
				body.push(
					`<text x="${round(PLOT.left + step * index + step / 2)}" y="${plotBottom + 18}" font-size="11" fill="#6b6b6b" text-anchor="middle">${escape(short(label, every > 1 ? 12 : Math.max(6, Math.floor(step / 6.2))))}</text>`,
				);
		for (const [s, series] of spec.series.entries()) {
			const color = COLORS[s % COLORS.length];
			const values = series.values.slice(0, spec.labels.length);
			if (spec.kind === "bar") {
				const bar = (step * 0.7) / spec.series.length;
				for (const [index, value] of values.entries())
					body.push(
						`<rect x="${round(PLOT.left + step * index + step * 0.15 + bar * s)}" y="${round(y(value))}" width="${round(bar)}" height="${round(Math.max(0, plotBottom - y(value)))}" rx="2" fill="${color}"/>`,
					);
				continue;
			}
			if (values.length === 0) continue;
			const points = values.map((value, index) => `${round(PLOT.left + step * index + step / 2)},${round(y(value))}`);
			if (spec.kind === "area")
				body.push(
					`<path d="M${points.join(" L")} L${round(PLOT.left + step * (values.length - 1) + step / 2)},${plotBottom} L${round(PLOT.left + step / 2)},${plotBottom} Z" fill="${color}" opacity="0.18"/>`,
				);
			body.push(
				`<polyline points="${points.join(" ")}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`,
			);
			// One point alone draws no line: show it.
			if (values.length === 1)
				body.push(`<circle cx="${points[0]!.split(",")[0]}" cy="${points[0]!.split(",")[1]}" r="3" fill="${color}"/>`);
		}
		keys = spec.series.length > 1 ? spec.series.map((series) => series.name) : [];
	}

	const key = legend(keys, plotBottom + 32);
	const height = plotBottom + 30 + key.height;
	const title = spec.title
		? `<text x="${PLOT.left}" y="22" font-size="14" font-weight="600" fill="#1c1c1c">${escape(short(spec.title, 64))}</text>`
		: "";
	return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${height}" viewBox="0 0 ${W} ${height}" font-family="${FONT}"><rect width="${W}" height="${height}" fill="#ffffff"/>${title}${body.join("")}${key.svg}</svg>`;
}
