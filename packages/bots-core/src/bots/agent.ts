// The bot's agent: the section that tells the model who it is (its name, purpose and the owner's instructions, as the
// settings hold them at each request), and the hook that hears each answer. Copied from the "bot" section and the
// afterResponse hook of the Worker's tools/catalog.ts; the bot's tools (web, files, computer, apps, memory) arrive with
// their topics in phase 3b.
import { defineExtension, type Extension, GenerationTask, hook, section } from "@knightcode/durable";
import type { BotSettings } from "./settings.ts";

/** The name every bot's extension is installed under: the conversation stores it and resolves it by this name. */
export const BOT_EXTENSION = "bots-core";

/** The bot's extension. `settings` is read at each request; `onReply` hears the text of every answer. */
export function botExtension(settings: () => Promise<BotSettings>, onReply: (text: string) => void): Extension {
	return defineExtension({
		name: BOT_EXTENSION,
		hooks: [
			hook(GenerationTask, {
				afterResponse: (message) => {
					const content = (message as { content?: unknown }).content;
					const blocks = Array.isArray(content) ? (content as { type?: string; text?: string }[]) : [];
					const text = blocks
						.filter((block) => block.type === "text")
						.map((block) => block.text ?? "")
						.join("");
					if (text) onReply(text);
				},
			}),
		],
		sections: [
			// First and stable: the owner's instructions, as the bot's settings hold them now.
			section("bot", async () => {
				const current = await settings();
				const lines = [
					`You are ${current.name}${current.purpose ? `, ${current.purpose}` : ""}.`,
					...(current.instructions ? ["", current.instructions] : []),
				];
				return lines.join("\n");
			}),
		],
	});
}
