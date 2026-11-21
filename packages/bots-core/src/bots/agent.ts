// The bot's agent: the section that tells the model who it is (its name, purpose and the owner's instructions, as the
// settings hold them at each request), its knowledge files, and the hook that hears each answer. Copied from the
// "bot" and "knowledge" sections, read_knowledge and the afterResponse hook of the Worker's tools/catalog.ts; the
// bot's other tools (web, computer, apps, memory) arrive with their topics in phase 3b. Deferred tools load through
// tool search, installed beside this extension as the Worker's botExtensions does.
import { createToolSearchExtension } from "@knightcode/durable/tool-search";
import { defineExtension, type Extension, GenerationTask, hook, section } from "@knightcode/durable";
import { type Knowledge, knowledgeText, knowledgeTool } from "../files/knowledge.ts";
import type { BotSettings } from "./settings.ts";

/** The name every bot's extension is installed under: the conversation stores it and resolves it by this name. */
export const BOT_EXTENSION = "bots-core";

/** What the bot's extension reads: its settings at each request, its knowledge files, and each answer's text. */
export interface BotAgent {
	settings(): Promise<BotSettings>;
	knowledge: Knowledge;
	onReply(text: string): void;
}

/** The bot's extensions: its own (sections, tools, hooks) and tool search over its deferred tools. */
export function botExtensions(agent: BotAgent): { core: Extension; toolSearch: Extension } {
	return { core: botExtension(agent), toolSearch: createToolSearchExtension() };
}

function botExtension(agent: BotAgent): Extension {
	return defineExtension({
		name: BOT_EXTENSION,
		tools: [knowledgeTool(agent.knowledge)],
		hooks: [
			hook(GenerationTask, {
				afterResponse: (message) => {
					const content = (message as { content?: unknown }).content;
					const blocks = Array.isArray(content) ? (content as { type?: string; text?: string }[]) : [];
					const text = blocks
						.filter((block) => block.type === "text")
						.map((block) => block.text ?? "")
						.join("");
					if (text) agent.onReply(text);
				},
			}),
		],
		sections: [
			// First and stable: the owner's instructions, as the bot's settings hold them now.
			section("bot", async () => {
				const current = await agent.settings();
				const lines = [
					`You are ${current.name}${current.purpose ? `, ${current.purpose}` : ""}.`,
					...(current.instructions ? ["", current.instructions] : []),
				];
				return lines.join("\n");
			}),
			section("knowledge", () => knowledgeText(agent.knowledge)),
		],
	});
}
