// A bot's knowledge files (spec section 8): the owner's uploads of kind "knowledge" for that bot, named in the prompt
// and read by name with read_knowledge. Copied from the Worker's tools/catalog.ts (the "knowledge" section and
// knowledgeTool) and BotObject's knowledge dependency; its edges changed from the user object to the file store.
import type { FileRef } from "@knightcode/bots-protocol";
import { defineTool } from "@knightcode/durable";
import { obj, str } from "@knightcode/schema";
import { type FileStore, getFile, listFiles } from "./files.ts";

/** A knowledge file's text goes to the model up to this many characters. */
const KNOWLEDGE_MAX = 50_000;

export interface Knowledge {
	list(): Promise<FileRef[]>;
	/** The file's text, or undefined when there is no knowledge file by that name. */
	read(name: string): Promise<string | undefined>;
}

/** The knowledge files of one bot of the account. */
export function botKnowledge(store: FileStore, accountId: string, botId: string): Knowledge {
	const list = () => store.database.account(accountId, (sql) => listFiles(sql, { botId, kind: "knowledge" }));
	return {
		list,
		read: async (name) => {
			const file = (await list()).find((candidate) => candidate.name === name);
			const found = file && (await getFile(store, accountId, file.id));
			return found ? new TextDecoder().decode(found.body) : undefined;
		},
	};
}

/** The prompt section naming the bot's knowledge files, or undefined when it has none. */
export async function knowledgeText(knowledge: Knowledge): Promise<string | undefined> {
	const files = await knowledge.list().catch(() => []);
	return files.length > 0
		? `Your knowledge files (read one with read_knowledge):\n${files.map((file) => `- ${file.name}`).join("\n")}`
		: undefined;
}

const text = (value: string, isError = false) => ({
	output: [{ type: "text" as const, text: value }],
	...(isError ? { isError } : {}),
});

/** read_knowledge: one knowledge file by name. */
export function knowledgeTool(knowledge: Knowledge) {
	return defineTool({
		name: "read_knowledge",
		description: "Read one of your knowledge files by name.",
		// The files are listed in the prompt; the reader loads through tool_search when needed.
		deferred: true,
		parameters: obj({ name: str() }),
		execute: async ({ name }) => {
			const content = await knowledge.read(name);
			if (content === undefined) return text("not found", true);
			return text(content.length > KNOWLEDGE_MAX ? `${content.slice(0, KNOWLEDGE_MAX)}\n…(truncated)` : content);
		},
	});
}
