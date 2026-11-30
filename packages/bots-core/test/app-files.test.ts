// Files for app tools: a provider's file parameter takes a library file's id, pinned before the gate and uploaded on run.
import { describe, expect, it } from "vitest";
import {
	fileSlotSchemas,
	givesFiles,
	hasFileSlots,
	type LibraryFile,
	pinFiles,
	pinnedFiles,
	type ReadLibraryFile,
	uploadFiles,
} from "../src/connectors/app-files.ts";

const UPLOAD = {
	type: "object",
	file_uploadable: true,
	description: "The file to upload.",
	properties: { name: { type: "string" }, mimetype: { type: "string" }, s3key: { type: "string" } },
};
const SCHEMA = {
	type: "object",
	properties: {
		folder: { type: "string" },
		file: UPLOAD,
		attachments: { type: "array", items: UPLOAD },
		maybe: { anyOf: [{ type: "null" }, UPLOAD] },
	},
};

const bytes = (text: string) => new TextEncoder().encode(text);

function library(files: Record<string, LibraryFile>): ReadLibraryFile {
	return async (id) => files[id];
}

describe("a call that sends no file", () => {
	it("sets none of the tool's file parameters, so an app without uploads still takes it", async () => {
		expect(await givesFiles(SCHEMA, { folder: "Reports" })).toBe(false);
		expect(await givesFiles(SCHEMA, { folder: "Reports", maybe: null })).toBe(false);
		expect(await givesFiles(SCHEMA, { file: { file: "file_1" } })).toBe(true);
		expect(await givesFiles(SCHEMA, { attachments: [{ file: "file_2" }] })).toBe(true);
	});
});

describe("file slot schemas", () => {
	it("offers a library file id in place of the provider's upload reference, everywhere it appears", () => {
		const offered = fileSlotSchemas(SCHEMA) as { properties: Record<string, any> };
		expect(offered.properties.folder).toEqual({ type: "string" });
		expect(offered.properties.file).toMatchObject({ required: ["file"], properties: { file: { type: "string" } } });
		expect(offered.properties.file.description).toMatch(/^The file to upload\. A file from the library/);
		expect(JSON.stringify(offered)).not.toContain("s3key");
		expect(offered.properties.attachments.items.required).toEqual(["file"]);
		expect(offered.properties.maybe.anyOf[1].required).toEqual(["file"]);
	});

	it("finds file parameters only where the provider marks them", () => {
		expect(hasFileSlots(SCHEMA)).toBe(true);
		expect(hasFileSlots({ type: "object", properties: { s3key: { type: "string" } } })).toBe(false);
	});
});

describe("pinning and uploading", () => {
	const report: LibraryFile = { id: "f1", name: "report.pdf", mime: "application/pdf", bytes: bytes("v1") };

	it("pins each file by name, type, size and hash, leaving other arguments alone", async () => {
		const pinned = await pinFiles(
			SCHEMA,
			{ folder: "x", file: { file: "f1" }, attachments: [{ file: "f1" }], maybe: null },
			library({ f1: report }),
		);
		const pin = {
			file: "f1",
			name: "report.pdf",
			mimeType: "application/pdf",
			size: 2,
			sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
		};
		expect(pinned).toEqual({ folder: "x", file: pin, attachments: [pin], maybe: null });
	});

	it("says what to give when a file is missing, not the bot's, or too large", async () => {
		await expect(pinFiles(SCHEMA, { file: { s3key: "k" } }, library({}))).rejects.toThrow(/\{"file": "<its id>"\}/);
		await expect(pinFiles(SCHEMA, { file: { file: "nope" } }, library({}))).rejects.toThrow(/no file nope/);
		const huge = { ...report, bytes: new Uint8Array(15 * 1024 * 1024 + 1) };
		await expect(pinFiles(SCHEMA, { file: { file: "f1" } }, library({ f1: huge }))).rejects.toThrow(/15 MB/);
	});

	it("finds the pinned files anywhere in the arguments, for the approval card", async () => {
		const pinned = await pinFiles(
			SCHEMA,
			{ folder: "x", file: { file: "f1" }, attachments: [{ file: "f1" }] },
			library({ f1: report }),
		);
		expect(pinnedFiles(pinned).map((file) => [file.name, file.size])).toEqual([
			["report.pdf", 2],
			["report.pdf", 2],
		]);
		expect(pinnedFiles({ folder: "x" })).toEqual([]);
	});

	it("uploads the pinned file and passes the provider's reference to the tool", async () => {
		const read = library({ f1: report });
		const pinned = await pinFiles(SCHEMA, { folder: "x", file: { file: "f1" } }, read);
		const uploaded: LibraryFile[] = [];
		const args = await uploadFiles(SCHEMA, pinned, read, async (file) => {
			uploaded.push(file);
			return { name: file.name, mimetype: file.mime, s3key: "key-1" };
		});
		expect(args).toEqual({ folder: "x", file: { name: "report.pdf", mimetype: "application/pdf", s3key: "key-1" } });
		expect(new TextDecoder().decode(uploaded[0]!.bytes)).toBe("v1");
	});

	it("sends nothing when the file changed after the owner approved it", async () => {
		const pinned = await pinFiles(SCHEMA, { file: { file: "f1" } }, library({ f1: report }));
		let uploads = 0;
		const upload = async () => {
			uploads++;
			return {};
		};
		const changed = library({ f1: { ...report, bytes: bytes("v2") } });
		await expect(uploadFiles(SCHEMA, pinned, changed, upload)).rejects.toThrow(/changed or was removed/);
		await expect(uploadFiles(SCHEMA, pinned, library({}), upload)).rejects.toThrow(/changed or was removed/);
		await expect(uploadFiles(SCHEMA, { file: { file: "f1" } }, library({ f1: report }), upload)).rejects.toThrow(
			/not checked/,
		);
		expect(uploads).toBe(0);
	});
});
