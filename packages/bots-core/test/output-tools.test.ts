// The tools whose results are files: a generated image is saved and shown in the chat, and share_file sends 1 to 5 of
// the computer's files (none over 25 MB) with its caption. From the Worker's tools.test.ts (its image case) and
// BotObject's share_file rules.
import type { Models } from "@knightcode/ai";
import type { FileRef } from "@knightcode/bots-protocol";
import type { ToolRegistration } from "@knightcode/durable";
import { expect, it } from "vitest";
import { imageTool, SHARE_FILE_MAX, shareFileTool } from "../src/files/index.ts";

const saveAs = async ({ name, bytes }: { name: string; bytes: Uint8Array }): Promise<FileRef> => ({
	id: `file_${name}`,
	name,
	mime: "application/octet-stream",
	size: bytes.length,
	kind: "bot-output",
	createdAt: 0,
});
const call = async (tool: ToolRegistration, args: unknown) => {
	const result = (await tool.execute(args as never, {} as never, undefined as never)) as {
		output: { text: string }[];
		isError?: boolean;
	};
	return { text: result.output.map((block) => block.text).join(""), isError: result.isError === true };
};

it("shows a generated image in the chat as well as saving it", async () => {
	const image = { id: "fake-image", provider: "fake", api: "fake-images", type: "image", name: "Fake image" } as never;
	const models = {
		generateImages: async () => ({
			stopReason: "stop",
			output: [{ type: "image", data: btoa("png"), mimeType: "image/png" }],
		}),
	} as unknown as Models;
	const posted: string[][] = [];
	const tool = imageTool({
		models,
		available: [image],
		save: saveAs,
		post: async (_text, files) => void posted.push(files.map((file) => file.name)),
	});
	const result = await call(tool, { prompt: "a red boat" });
	expect(posted).toHaveLength(1);
	expect(posted[0]![0]).toMatch(/^image-.*\.png$/);
	expect(result.text).toContain("shown in the chat");
});

it("shares 1 to 5 of the computer's files with the caption, and nothing when one cannot be read or is too big", async () => {
	const files: Record<string, number> = { "~/a.txt": 3, "~/b.pdf": 10, "~/huge.bin": SHARE_FILE_MAX + 1 };
	const posts: { text: string; names: string[] }[] = [];
	const tool = shareFileTool({
		read: async (path) =>
			path in files
				? { name: path.split("/").pop()!, bytes: new Uint8Array(files[path]!) }
				: { error: `${path}: no such file` },
		save: saveAs,
		post: async (text, saved) => void posts.push({ text, names: saved.map((file) => file.name) }),
	});
	expect(await call(tool, { paths: [] })).toMatchObject({ isError: true, text: "Share 1 to 5 files at a time." });
	expect((await call(tool, { paths: ["~/a.txt", "~/gone.txt"] })).text).toBe(
		"Nothing was shared. ~/gone.txt: no such file",
	);
	expect((await call(tool, { paths: ["~/huge.bin"] })).text).toMatch(
		/^Nothing was shared\. ~\/huge\.bin is over 25 MB\.$/,
	);
	expect(posts).toEqual([]);
	const shared = await call(tool, { paths: ["~/a.txt", "~/b.pdf"], caption: "The report" });
	expect(shared).toMatchObject({ isError: false, text: expect.stringMatching(/^Shared a\.txt, b\.pdf in the chat\./) });
	expect(posts).toEqual([{ text: "The report", names: ["a.txt", "b.pdf"] }]);
});
