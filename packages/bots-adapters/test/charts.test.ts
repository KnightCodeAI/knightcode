// Chart pictures for chat apps that cannot draw a chart block: the PNG drawn with resvg in the bundled font, a reply's
// charts as pictures or text, and Slack's three-step upload. From the Worker's charts.test.ts; Slack's Web API is a
// local server instead of a stubbed fetch.
import { createServer, type Server } from "node:http";
import { afterEach, expect, it } from "vitest";
import { chartPng, replyWithCharts } from "../src/channels/charts.ts";
import { slack } from "../src/providers/messaging/slack/index.ts";

const bar = {
	kind: "bar" as const,
	title: "Sales",
	labels: ["Jan", "Feb"],
	series: [{ name: "Units", values: [3, 5] }],
};
const block = (spec: unknown) => `\`\`\`chart\n${JSON.stringify(spec)}\n\`\`\``;

const size = (png: Uint8Array) => {
	const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
	return { signature: [...png.subarray(0, 4)], width: view.getUint32(16), height: view.getUint32(20) };
};

it("draws the chart to a PNG, with its words drawn in the bundled font", async () => {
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

let server: Server | undefined;
afterEach(async () => {
	await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
	server = undefined;
});

it("uploads a chart to Slack in its three steps, and posts the data when the app may not upload", async () => {
	const calls: string[] = [];
	let allowed = true;
	server = createServer((request, response) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => {
			const body = Buffer.concat(chunks);
			const path = request.url ?? "";
			const json = (value: unknown) =>
				response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
			// Slack's Web API reads JSON or a form; the upload URL takes the file's bytes.
			calls.push(`${path.replace("/api/", "")} ${path === "/up/1" ? `<${body.length} bytes>` : body.toString()}`);
			if (path === "/api/chat.postMessage") return json({ ok: true, ts: "1.1" });
			if (path === "/api/files.getUploadURLExternal")
				return json(
					allowed ? { ok: true, upload_url: `${origin}/up/1`, file_id: "F1" } : { ok: false, error: "missing_scope" },
				);
			if (path === "/up/1") return response.end("OK");
			if (path === "/api/files.completeUploadExternal") return json({ ok: true });
			response.writeHead(404).end();
		});
	});
	await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
	const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	const { sender } = slack({
		apiUrl: `${origin}/api`,
		sessionSecret: "unused",
		appOrigin: "https://bots.example",
		token: async () => "xoxb-test",
	});
	const link = {
		channel: "slack" as const,
		externalChat: "T1:D42",
		accountId: "acct",
		botId: "b",
		mode: "direct" as const,
	};
	const image = { name: "chart-1.png", png: new Uint8Array(1234), alt: "Sales", fallback: "Sales\nJan: 3" };
	expect(await sender.send(link, { text: "[Chart: Sales]", images: [image] })).toEqual({ ok: true, messageId: "1.1" });
	expect(calls).toEqual([
		'chat.postMessage {"channel":"D42","text":"[Chart: Sales]"}',
		"files.getUploadURLExternal filename=chart-1.png&length=1234",
		"/up/1 <1234 bytes>",
		'files.completeUploadExternal {"files":[{"id":"F1","title":"Sales"}],"channel_id":"D42"}',
	]);
	calls.length = 0;
	allowed = false;
	await sender.send(link, { text: "", images: [image] });
	expect(calls).toEqual([
		"files.getUploadURLExternal filename=chart-1.png&length=1234",
		'chat.postMessage {"channel":"D42","text":"Sales\\nJan: 3"}',
	]);
});
