// Pages, the pure parts: blocks are checked and free of markup, and live widgets refresh by reading data. From the
// Worker's pages.test.ts (its first and third cases); the third's model-call counter is gone with the model factory it
// counted (widgets.ts imports no model). Storing pages is in apps/bots-api/test/pages.test.ts.
import type { PageBlock } from "@knightcode/bots-protocol";
import { expect, it } from "vitest";
import { PageRefused, validateBlocks } from "../src/pages/pages.ts";
import { refreshPage, refreshWidget } from "../src/pages/widgets.ts";

it("rejects a block carrying HTML or script", () => {
	expect(() => validateBlocks([{ type: "text", id: "t1", text: "Hi <script>alert(1)</script>" }])).toThrow(PageRefused);
	expect(() => validateBlocks([{ type: "text", id: "t1", text: '<img src=x onerror="alert(1)">' }])).toThrow(
		/HTML or script/,
	);
	// A code page's own HTML is allowed (it runs only in the client's sandboxed frame); its data is still scanned.
	expect(validateBlocks([{ type: "html", id: "h1", html: "<b>x</b><script>page.data</script>" }])).toHaveLength(1);
	expect(() =>
		validateBlocks([{ type: "html", id: "h1", html: "<b>x</b>", data: { note: "<script>x</script>" } }]),
	).toThrow(PageRefused);
	expect(() => validateBlocks([{ type: "table", id: "t2", columns: ["a"], rows: [["javascript:alert(1)"]] }])).toThrow(
		PageRefused,
	);
	// Markdown and structured blocks are fine.
	expect(validateBlocks([{ type: "text", id: "t1", text: "# Report\n\n**Revenue** is up 3% (a < b)." }])).toHaveLength(
		1,
	);
	// At most 500 blocks, and only the block types the contract names.
	expect(() =>
		validateBlocks(Array.from({ length: 501 }, (_, index) => ({ type: "text", id: `t${index}`, text: "x" }))),
	).toThrow(/at most 500/);
	expect(() => validateBlocks([{ type: "marquee", id: "m1" }])).toThrow(PageRefused);
});

it("refreshes widgets by reading data", async () => {
	const widget: Extract<PageBlock, { type: "widget" }> = {
		type: "widget",
		id: "w1",
		title: "Open invoices",
		source: { kind: "routine", ref: "b1/rt_invoices" },
		view: "number",
	};
	const readers = {
		routineOutput: async () => "There are 7 open invoices.",
		connectorRead: async () => ({ rows: [] }),
		file: async () => undefined,
	};
	const refreshed = await refreshWidget(widget, readers, 1_000);
	expect(refreshed).toMatchObject({ data: 7, refreshedAt: 1_000 });
	const blocks = await refreshPage(
		[
			{ type: "text", id: "t", text: "x" },
			{ ...widget, view: "list", source: { kind: "file", ref: "f1" } },
		],
		{
			...readers,
			file: async () => "- one\n- two",
		},
	);
	expect(blocks[1]).toMatchObject({ data: ["one", "two"] });
	// A source that cannot be read leaves the widget as it was.
	expect(
		await refreshWidget(widget, { ...readers, routineOutput: async () => Promise.reject(new Error("down")) }),
	).toBe(widget);
});

it("embeds the owner's pictures a page names as file:<id>, and refuses anything that is not a picture", async () => {
	const { withPageImages } = await import("../src/pages/tools.ts");
	const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
	const files: Record<string, { mime: string; bytes: Uint8Array }> = {
		file_logo: { mime: "image/png", bytes: png },
		file_notes: { mime: "text/plain", bytes: new Uint8Array([104, 105]) },
	};
	const read = async (id: string) => files[id];
	const html = '<img src="file:file_logo"><div style="background:url(file:file_logo)"></div>';
	const embedded = await withPageImages(html, read);
	expect(embedded).toBe(
		`<img src="data:image/png;base64,${btoa(String.fromCharCode(...png))}"><div style="background:url(data:image/png;base64,${btoa(String.fromCharCode(...png))})"></div>`,
	);
	expect(await withPageImages("<p>no pictures</p>", read)).toBe("<p>no pictures</p>");
	await expect(withPageImages('<img src="file:file_notes">', read)).rejects.toThrow(/not a picture/);
	await expect(withPageImages('<img src="file:file_missing">', read)).rejects.toThrow(/not a picture/);
});
