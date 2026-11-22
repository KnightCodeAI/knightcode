// Tools whose results are files for the owner (spec section 5): generate_image, offered only when one of the account's
// own providers has an image model (with several, the bot asks which), and share_file, files from the bot's computer.
// Each file is saved to the owner's files as the bot's output and shown in the chat as the bot's message. Copied from
// the Worker's tools/image-tool.ts and BotObject's #shareFileTool; their edges (saving, posting, reading the computer)
// are given.
import type { ImageApi, ImageModel as AnyImageModel, Models } from "@knightcode/ai";
import type { FileRef } from "@knightcode/bots-protocol";
import { defineTool, type ToolRegistration } from "@knightcode/durable";
import { arr, obj, opt, str } from "@knightcode/schema";
import { type FileStore, putFile } from "./files.ts";

type ImageModel = AnyImageModel<ImageApi>;

/** Saves one file as the bot's output. */
export type SaveOutput = (file: { name: string; mime?: string; bytes: Uint8Array }) => Promise<FileRef>;

/** Saves files as `botId`'s output, in the owner's files. */
export function botOutput(store: FileStore, accountId: string, botId: string): SaveOutput {
	return ({ name, mime, bytes }) =>
		putFile(store, accountId, { name, ...(mime ? { mime } : {}), kind: "bot-output", botId }, bytes);
}

/** Puts saved files in the chat, as the bot's message with them attached. */
export type PostFiles = (text: string, files: FileRef[]) => Promise<void>;

const say = (value: string, isError = false) => ({
	output: [{ type: "text" as const, text: value }],
	...(isError ? { isError } : {}),
});

/** The image models the account's connected providers can run now. */
export async function availableImageModels(models: Models): Promise<ImageModel[]> {
	try {
		return [...(await models.getAvailableOfType("image"))] as ImageModel[];
	} catch {
		return [];
	}
}

const extension = (mime: string) => (mime.split("/")[1] ?? "png").replace("jpeg", "jpg");

/** generate_image over `available` (not empty). */
export function imageTool(input: {
	models: Models;
	available: ImageModel[];
	save: SaveOutput;
	post: PostFiles;
}): ToolRegistration {
	const ids = input.available.map((model) => `${model.provider}/${model.id}`);
	return defineTool({
		name: "generate_image",
		description: `Create an image from a description and save it to the user's files. Image models available: ${ids.join(", ")}.${
			ids.length > 1 ? " Ask the user which to use if they have not said." : ""
		}`,
		deferred: true,
		parameters: obj({
			prompt: str(),
			model: opt(str({ description: "provider/model, one of the available image models" })),
		}),
		execute: async ({ prompt, model }) => {
			const chosen = model
				? input.available.find((candidate) => `${candidate.provider}/${candidate.id}` === model)
				: input.available.length === 1
					? input.available[0]
					: undefined;
			if (!chosen) return say(`Choose one of these image models: ${ids.join(", ")}.`, true);
			const result = await input.models.generateImages(chosen, { input: [{ type: "text", text: prompt }] });
			if (result.stopReason !== "stop") return say(result.errorMessage ?? "The image failed.", true);
			const saved: FileRef[] = [];
			for (const [index, block] of result.output.entries()) {
				if (block.type !== "image") continue;
				const bytes = Uint8Array.from(atob(block.data), (c) => c.charCodeAt(0));
				saved.push(
					await input.save({
						name: `image-${Date.now()}-${index + 1}.${extension(block.mimeType)}`,
						mime: block.mimeType,
						bytes,
					}),
				);
			}
			// The owner sees the picture where they asked for it, not only in their files.
			if (saved.length) await input.post("", saved);
			const shown = saved.length
				? " They are shown in the chat already; do not link or describe them unless asked."
				: "";
			return say(`${JSON.stringify({ saved: saved.map((file) => ({ id: file.id, name: file.name })) })}${shown}`);
		},
	}) as ToolRegistration;
}

/** The largest file share_file sends. */
export const SHARE_FILE_MAX = 25 * 1024 * 1024;

/** share_file: files read from the bot's computer (`read`), as attachments in the chat. */
export function shareFileTool(input: {
	read(path: string): Promise<{ name: string; bytes: Uint8Array } | { error: string }>;
	save: SaveOutput;
	post: PostFiles;
}): ToolRegistration {
	return defineTool({
		name: "share_file",
		description:
			"Send the owner files from your computer as chat attachments (up to 5, 25 MB each), instead of only naming a path.",
		deferred: true,
		parameters: obj({
			paths: arr(str({ description: "A path on your computer; ~/ is your home folder" })),
			caption: opt(str()),
		}),
		execute: async (args) => {
			if (args.paths.length === 0 || args.paths.length > 5) return say("Share 1 to 5 files at a time.", true);
			const files: FileRef[] = [];
			for (const path of args.paths) {
				const read = await input.read(path);
				if ("error" in read) return say(`Nothing was shared. ${read.error}`, true);
				if (read.bytes.length > SHARE_FILE_MAX)
					return say(`Nothing was shared. ${path} is over ${SHARE_FILE_MAX / 1024 / 1024} MB.`, true);
				files.push(await input.save({ name: read.name, bytes: read.bytes }));
			}
			await input.post((args.caption ?? "").slice(0, 2000), files);
			return say(
				`Shared ${files.map((file) => file.name).join(", ")} in the chat. Do not repeat their contents unless asked.`,
			);
		},
	}) as ToolRegistration;
}
