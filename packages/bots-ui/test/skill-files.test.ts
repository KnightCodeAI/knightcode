// A skill's files on the device: where they show, which paths are refused, and skills read from a folder or zip.
import { expect, it } from "vitest";
import {
	folderOf,
	frontmatter,
	limitProblem,
	lookOf,
	pathProblem,
	readZipFiles,
	sizeText,
	skillsFromFiles,
	toUpload,
	uploadBytes,
	uploadSize,
} from "../src/skills/skill-files.ts";

const text = (value: string) => new TextEncoder().encode(value);

it("groups files by their folder and says what each looks like", () => {
	expect(
		["references/a.md", "scripts/run.py", "assets/logo.png", "forms.md", "other/x.md", "references"].map(folderOf),
	).toEqual(["references", "scripts", "assets", "", "", ""]);
	expect(["a.md", "run.py", "logo.PNG", "font.ttf", "Makefile"].map(lookOf)).toEqual([
		"text",
		"code",
		"image",
		"binary",
		"text",
	]);
	expect([12, 2048, 3 * 1024 * 1024].map(sizeText)).toEqual(["12 B", "2 KB", "3.0 MB"]);
});

it("refuses paths that leave the skill's folder or take SKILL.md, as the Worker does", () => {
	expect(pathProblem("references/notes.md")).toBeUndefined();
	for (const bad of ["", "/etc/x", "C:/x", "a\\b", "../x", "a/./b", "a//b", "SKILL.md", "x".repeat(201)])
		expect(pathProblem(bad), bad).toBeDefined();
	expect(limitProblem([{ path: "big.bin", size: 2 * 1024 * 1024 }])).toMatch(/at most 1 MB/);
	expect(limitProblem(Array.from({ length: 101 }, (_, index) => ({ path: `f${index}`, size: 1 })))).toMatch(
		/100 files/,
	);
	expect(limitProblem([{ path: "a", size: 10 }])).toBeUndefined();
});

it("keeps text as text and anything else as base64, and sizes both by their bytes", () => {
	const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]);
	const upload = toUpload("assets/logo.png", png);
	expect(upload.encoding).toBe("base64");
	expect([...uploadBytes(upload)]).toEqual([...png]);
	expect(uploadSize(upload)).toBe(png.length);
	expect(toUpload("a.md", text("héllo"))).toEqual({ path: "a.md", content: "héllo" });
	expect(uploadSize({ path: "a.md", content: "héllo" })).toBe(6);
});

it("reads folded and literal frontmatter values, and values that go on over indented lines", () => {
	const { fields, body } = frontmatter(
		'---\nname: pdf\ndescription: >\n  Use this skill whenever\n  the user has a PDF.\nnotes: |\n  one\n  two\nlong: starts here\n  and goes on\nquoted: "x: y"\n---\nThe steps.',
	);
	expect(fields).toMatchObject({
		name: "pdf",
		description: "Use this skill whenever the user has a PDF.",
		notes: "one\ntwo",
		long: "starts here and goes on",
		quoted: "x: y",
	});
	expect(body).toBe("The steps.");
	expect(
		frontmatter('---\nname: pdf\ndescription: >\n  folded\ntags: [a, b]\nq: "x: y"\n---\nok').problem,
	).toBeUndefined();
});

it("says what is broken in front matter instead of reading it as text", () => {
	expect(frontmatter("---\nname: t-bad\ndescription: [unclosed\n  - : :\n---\nBody.").problem).toBe(
		'"description" opens a [ it never closes',
	);
	expect(frontmatter('---\nname: "t-bad\n---\nBody.').problem).toBe('"name" opens a quote it never closes');
	expect(frontmatter("---\nname: t-bad\njust words\n---\nBody.").problem).toBe(
		'front matter line 3 is not "key: value"',
	);
	expect(frontmatter("---\nname: t-bad\nBody with no closing mark.").problem).toBe(
		"its front matter has no closing ---",
	);
	expect(frontmatter("No front matter at all.").problem).toBeUndefined();
	const [skill] = skillsFromFiles(
		new Map([["t-bad/SKILL.md", text("---\nname: t-bad\ndescription: [unclosed\n---\nBody.")]]),
	);
	expect(skill!.problem).toMatch(/never closes/);
});

it("finds every skill in a set of files, each with its own folder's files and no hidden or secret ones", () => {
	const files = new Map<string, Uint8Array>([
		["bundle/pdf/SKILL.md", text("---\nname: pdf\ndescription: PDFs\n---\nRun scripts/fill.py.")],
		["bundle/pdf/scripts/fill.py", text("print(1)")],
		["bundle/pdf/references/forms.md", text("# Forms")],
		["bundle/pdf/.DS_Store", text("junk")],
		["bundle/pdf/.env", text("KEY=1")],
		["bundle/pdf/credentials.json", text("{}")],
		["bundle/pdf/extra/SKILL.md", text("Inner steps.")],
		["bundle/pdf/extra/notes.md", text("inner")],
		["bundle/README.md", text("not a skill file")],
	]);
	const skills = skillsFromFiles(files);
	expect(skills.map((skill) => [skill.root, skill.name, skill.files.map((file) => file.path), skill.skipped])).toEqual([
		["bundle/pdf/", "pdf", ["references/forms.md", "scripts/fill.py"], 3],
		["bundle/pdf/extra/", "extra", ["notes.md"], 0],
	]);
	expect(skills[0]!.description).toBe("PDFs");
	expect(skills[0]!.content).toBe("Run scripts/fill.py.");
});

it("reads a zip's files, stored or deflated, and leaves out folders and encrypted entries", async () => {
	const entries: [string, Uint8Array, boolean, number][] = [
		["my-skill/", new Uint8Array(), false, 0],
		["my-skill/SKILL.md", text("---\nname: my-skill\n---\nSteps."), true, 0],
		["my-skill/scripts/run.sh", text("#!/bin/sh\necho hi\n".repeat(20)), true, 0],
		["my-skill/assets/blank.bin", Uint8Array.from([0, 1, 2, 3]), false, 0],
		["my-skill/locked.txt", text("secret"), false, 1],
	];
	const parts: Uint8Array[] = [];
	const directory: Uint8Array[] = [];
	let offset = 0;
	for (const [path, plain, deflate, flags] of entries) {
		const name = text(path);
		const data = deflate
			? new Uint8Array(
					await new Response(
						new Blob([plain as BlobPart]).stream().pipeThrough(new CompressionStream("deflate-raw")),
					).arrayBuffer(),
				)
			: plain;
		const local = new DataView(new ArrayBuffer(30));
		local.setUint32(0, 0x04034b50, true);
		local.setUint16(26, name.length, true);
		const central = new DataView(new ArrayBuffer(46));
		central.setUint32(0, 0x02014b50, true);
		central.setUint16(8, flags, true);
		central.setUint16(10, deflate ? 8 : 0, true);
		central.setUint32(20, data.length, true);
		central.setUint32(24, plain.length, true);
		central.setUint16(28, name.length, true);
		central.setUint32(42, offset, true);
		parts.push(new Uint8Array(local.buffer), name, data);
		directory.push(new Uint8Array(central.buffer), name);
		offset += 30 + name.length + data.length;
	}
	const end = new DataView(new ArrayBuffer(22));
	end.setUint32(0, 0x06054b50, true);
	end.setUint16(10, entries.length, true);
	end.setUint32(16, offset, true);
	const all = [...parts, ...directory, new Uint8Array(end.buffer)];
	const bytes = new Uint8Array(all.reduce((sum, part) => sum + part.length, 0));
	let at = 0;
	for (const part of all) (bytes.set(part, at), (at += part.length));

	const files = await readZipFiles(bytes);
	expect([...files.keys()]).toEqual(["my-skill/SKILL.md", "my-skill/scripts/run.sh", "my-skill/assets/blank.bin"]);
	const [skill] = skillsFromFiles(files);
	expect(skill!.files.map((file) => [file.path, file.encoding ?? "utf8"])).toEqual([
		["assets/blank.bin", "base64"],
		["scripts/run.sh", "utf8"],
	]);
	await expect(readZipFiles(text("not a zip"))).rejects.toThrow("This is not a zip file.");
});

it("reads a SKILL.md that only a person starts (disable-model-invocation) as the owner's to start", () => {
	const encode = (text: string) => new TextEncoder().encode(text);
	const [gated] = skillsFromFiles(
		new Map([
			[
				"deploy/SKILL.md",
				encode("---\nname: deploy\ndescription: Ship it.\ndisable-model-invocation: true\n---\n\nSteps.\n"),
			],
		]),
	);
	expect(gated).toMatchObject({ name: "deploy", ownerOnly: true });
	const [open] = skillsFromFiles(
		new Map([["notes/SKILL.md", encode("---\nname: notes\ndescription: Take notes.\n---\n\nSteps.\n")]]),
	);
	expect(open).not.toHaveProperty("ownerOnly");
});
