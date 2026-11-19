// Chart pictures for chat apps that cannot draw a chart block: the spec, the SVG, and the PNG drawn in the Worker.
import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import { claimBotAddress } from "../src/channels/addresses.ts";
import { chartSvg, chartText, drawable, extractCharts, parseChart } from "../src/charts/chart-svg.ts";
import { chartPng, replyWithCharts } from "../src/charts/render.ts";
import { emailChannel } from "../src/channels/email.ts";
import { slackChannel } from "../src/channels/slack.ts";
import { abilitiesText } from "../src/tools/catalog.ts";
import { signedInPrincipal } from "./helpers.ts";

const bar = { kind: "bar" as const, title: "Sales", labels: ["Jan", "Feb"], series: [{ name: "Units", values: [3, 5] }] };
const block = (spec: unknown) => `\`\`\`chart\n${JSON.stringify(spec)}\n\`\`\``;

it("reads a chart block, and leaves anything else alone", () => {
	expect(parseChart(JSON.stringify(bar))).toEqual(bar);
	expect(parseChart("not json")).toBeUndefined();
	expect(parseChart(JSON.stringify({ ...bar, kind: "radar" }))).toBeUndefined();
	expect(parseChart(JSON.stringify({ ...bar, series: [{ name: "Units", values: [1, "2"] }] }))).toBeUndefined();
	expect(parseChart(JSON.stringify({ ...bar, labels: Array.from({ length: 61 }, (_unused, index) => String(index)) }))).toBeUndefined();
	const found = extractCharts(`Before\n\n${block(bar)}\n\nAfter\n\n\`\`\`chart\nnope\n\`\`\`\n\n\`\`\`js\nlet a = 1;\n\`\`\``, (index) => `<chart ${index}>`);
	expect(found.charts).toEqual([bar]);
	expect(found.text).toBe("Before\n\n<chart 0>\n\nAfter\n\n```chart\nnope\n```\n\n```js\nlet a = 1;\n```");
	expect(chartText(bar)).toBe("Sales\nJan: 3\nFeb: 5");
	expect(chartText({ kind: "line", labels: ["Q1"], series: [{ name: "A", values: [1.234] }, { name: "B", values: [2] }] })).toBe("A, B\nQ1: A 1.23, B 2");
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
		const drawn = chartSvg({ kind, labels: ["A", "B", "C"], series: [{ name: "One", values: [1, 2, 3] }, { name: "Two", values: [3, 0, 1] }] });
		expect(drawn).toMatch(/^<svg xmlns="http:\/\/www.w3.org\/2000\/svg" width="560" height="\d+"/);
		expect(drawn).not.toMatch(/NaN|undefined|Infinity/);
		expect(drawn).toContain(kind === "pie" ? "A: 1" : ">One<");
	}
	expect(chartSvg({ kind: "pie", labels: ["All"], series: [{ name: "x", values: [7] }] })).toContain("<circle");
	expect(chartSvg({ kind: "line", labels: ["Only"], series: [{ name: "x", values: [0] }] })).not.toMatch(/NaN|Infinity/);
});

const size = (png: Uint8Array) => {
	const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
	return { signature: [...png.subarray(0, 4)], width: view.getUint32(16), height: view.getUint32(20) };
};

it("draws the chart to a PNG in the Worker, with its words drawn in the bundled font", async () => {
	const png = await chartPng(bar);
	expect(size(png)).toMatchObject({ signature: [0x89, 0x50, 0x4e, 0x47], width: 1120 });
	expect(size(png).height).toBeGreaterThan(400);
	// The same chart with another title is another picture: text is really drawn, not skipped for want of a font.
	const other = await chartPng({ ...bar, title: "Salez" });
	expect(other.length).toBeGreaterThan(2_000);
	expect(Buffer.from(other).equals(Buffer.from(png))).toBe(false);
	expect(Buffer.from(await chartPng(bar)).equals(Buffer.from(png))).toBe(true);
});

it("turns a reply's charts into pictures, and into text when they cannot be drawn", async () => {
	const hindi = { ...bar, title: "बिक्री" };
	const reply = await replyWithCharts(`Here:\n\n${block(bar)}\n\nAnd:\n\n${block(hindi)}`);
	expect(reply.text).toBe("Here:\n\n[Chart: Sales]\n\nAnd:\n\nबिक्री\nJan: 3\nFeb: 5");
	expect(reply.images).toMatchObject([{ name: "chart-1.png", alt: "Sales", fallback: "Sales\nJan: 3\nFeb: 5" }]);
	expect(await replyWithCharts("No charts here.")).toEqual({ text: "No charts here.", images: [] });
	// A chat app shows the picture with its title, so the text does not name it again.
	expect((await replyWithCharts(`Here:\n\n${block(bar)}\n\nDone.`, false)).text).toBe("Here:\n\nDone.");
});

it("uploads a chart to Slack in its three steps, and posts the data when the app may not upload", async () => {
	const realFetch = globalThis.fetch;
	const calls: string[] = [];
	let allowed = true;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input instanceof Request ? input.url : input);
		const body = typeof init?.body === "string" ? init.body : init?.body instanceof URLSearchParams ? init.body.toString() : `<${(init?.body as Uint8Array | undefined)?.length ?? 0} bytes>`;
		calls.push(`${url.replace("https://slack.test/api/", "")} ${body}`);
		if (url.endsWith("/chat.postMessage")) return Response.json({ ok: true, ts: "1.1" });
		if (url.endsWith("/files.getUploadURLExternal")) return Response.json(allowed ? { ok: true, upload_url: "https://files.slack.test/up/1", file_id: "F1" } : { ok: false, error: "missing_scope" });
		if (url === "https://files.slack.test/up/1") return new Response("OK");
		if (url.endsWith("/files.completeUploadExternal")) return Response.json({ ok: true });
		return new Response("no", { status: 404 });
	}) as typeof fetch;
	try {
		const env = {
			SLACK_API_URL: "https://slack.test/api",
			USER: { idFromName: () => "id", get: () => ({ credentialRead: async () => ({ type: "api_key", key: "xoxb-test" }) }) },
		} as never;
		const link = { channel: "slack" as const, externalChat: "T1:D42", accountId: "acct", botId: "b", mode: "direct" as const };
		const image = { name: "chart-1.png", png: new Uint8Array(1234), alt: "Sales", fallback: "Sales\nJan: 3" };
		expect(await slackChannel.send(env, link, { text: "[Chart: Sales]", images: [image] })).toEqual({ ok: true, messageId: "1.1" });
		expect(calls).toEqual([
			'chat.postMessage {"channel":"D42","text":"[Chart: Sales]"}',
			"files.getUploadURLExternal filename=chart-1.png&length=1234",
			"https://files.slack.test/up/1 <1234 bytes>",
			'files.completeUploadExternal {"files":[{"id":"F1","title":"Sales"}],"channel_id":"D42"}',
		]);
		calls.length = 0;
		allowed = false;
		await slackChannel.send(env, link, { text: "", images: [image] });
		expect(calls).toEqual(["files.getUploadURLExternal filename=chart-1.png&length=1234", 'chat.postMessage {"channel":"D42","text":"Sales\\nJan: 3"}']);
	} finally {
		globalThis.fetch = realFetch;
	}
});

it("attaches a chart to an email reply", async () => {
	const owner = await signedInPrincipal();
	const sent: Record<string, unknown>[] = [];
	const mailer = { ...env, EMAIL: { send: async (message: Record<string, unknown>) => void sent.push(message) } } as never;
	await claimBotAddress(env.DB, { address: "charts.ada@bots.knightcode.dev", botId: "chart-mail-bot", accountId: owner.accountId });
	const link = { channel: "email" as const, externalChat: "ada@example.com", accountId: owner.accountId, botId: "chart-mail-bot", mode: "direct" as const };
	const result = await emailChannel.send(mailer, link, { text: "", replyTo: "<m1@example.com>", subject: "Numbers", images: [{ name: "chart-1.png", png: new Uint8Array(10), alt: "Sales", fallback: "x" }] });
	expect(result.ok).toBe(true);
	// A mail of only a picture still says what it is.
	expect(sent[0]).toMatchObject({ text: "[Chart: Sales]", subject: "Re: Numbers", attachments: [{ disposition: "attachment", filename: "chart-1.png", type: "image/png" }] });
});

it("tells the bot the chart block's shape, and that shape is one the app draws", () => {
	const line = abilitiesText(false).split("\n").find((text) => text.includes("```chart"))!;
	const json = line.slice(line.indexOf("{"), line.lastIndexOf("}") + 1).replace('"bar"|"line"|"area"|"pie"', '"bar"').replaceAll("…", "x");
	const spec = parseChart(json);
	expect(spec).toMatchObject({ kind: "bar", labels: ["x"], series: [{ name: "x", values: [1, 2] }] });
});
