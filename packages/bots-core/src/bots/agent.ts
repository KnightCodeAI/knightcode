// The bot's agent: the section that tells the model who it is (its name, purpose and the owner's instructions, as the
// settings hold them at each request), its knowledge files, its outward actions (through the approval gate), and the
// hooks around each request: a reply right after a card that waits for the owner may be silent, an empty one is asked
// again, and reasoning another upstream cannot read is left out. Copied from the "bot" and "knowledge" sections,
// read_knowledge, send_email, comment_on_github, the memory sections, the shortening of old messages and the request
// hooks of the Worker's tools/catalog.ts; the bot's other tools (web, computer) arrive with their topics in phase 3b,
// and other topics' tools (routines, memory) come in through `BotAgent.tools`. Its apps' tools and the apps section come
// from the connectors (`BotAgent.apps`): as on the Worker, they are part of this one
// extension, built again and installed under the same name when the bot's apps change, so a bot stored before any app
// existed gets them too. Deferred tools load through tool search, installed beside this extension.
import { createToolSearchExtension } from "@knightcode/durable/tool-search";
import type { AssistantMessage } from "@knightcode/ai";
import {
	defineExtension,
	type Extension,
	GenerationTask,
	hook,
	section,
	type ToolRegistration,
} from "@knightcode/durable";
import { type Gate, githubCommentTool, sendEmailTool } from "../actions/action-tools.ts";
import { type Knowledge, knowledgeText, knowledgeTool } from "../files/knowledge.ts";
import { shortenOldMessages } from "../memory/context-rules.ts";
import { askedOwner, guardModelReply, reasoningGuard } from "../threads/model-reply.ts";
import type { BotSettings } from "./settings.ts";

/** The name every bot's extension is installed under: the conversation stores it and resolves it by this name. */
export const BOT_EXTENSION = "bots-core";

/** What the bot's extension reads: its settings at each request, its knowledge files, its gate, and each answer's text. */
export interface BotAgent {
	settings(): Promise<BotSettings>;
	knowledge: Knowledge;
	/** Decides and delivers the bot's outward actions. */
	gate: Gate;
	onReply(text: string): void;
	/** Every provider response, with its usage report (the usage page records each run's spend). */
	onResponse?(message: AssistantMessage): void;
	/** The bot's apps as they are now: their tools (with use_app) and the apps section of its prompt. */
	apps?: { tools: readonly ToolRegistration[]; text(): Promise<string | undefined> };
	/** Tools other topics give the bot (its routines, its memory). */
	tools?: readonly ToolRegistration[];
	/** The skills section: the skills the bot may use. */
	skills?(): Promise<string | undefined>;
	/** The bot's memory as the prompt shows it: the owner's shared notes, then its own notes index and open work. */
	memory?: { shared(): Promise<string | undefined>; own(): Promise<string | undefined> };
}

/** The bot's extensions: its own (sections, tools, hooks) and tool search over its deferred tools. */
export function botExtensions(agent: BotAgent): { core: Extension; toolSearch: Extension } {
	return { core: botExtension(agent), toolSearch: createToolSearchExtension() };
}

function botExtension(agent: BotAgent): Extension {
	const reasoning = reasoningGuard();
	let waitingForOwner = false;
	return defineExtension({
		name: BOT_EXTENSION,
		tools: [
			knowledgeTool(agent.knowledge),
			sendEmailTool(agent.gate),
			githubCommentTool(agent.gate),
			...(agent.apps?.tools ?? []),
			...(agent.tools ?? []),
		] as ToolRegistration[],
		hooks: [
			hook(GenerationTask, {
				beforeRequest: (request) => {
					waitingForOwner = askedOwner(request.messages as readonly { role: string; content?: unknown }[]);
					// Old messages are shortened by rule, so a long thread reaches a paid summary only when even that does not fit.
					return { messages: reasoning.messages(shortenOldMessages(request.messages)) };
				},
				afterResponse: (message) => {
					reasoning.response(message as AssistantMessage);
					agent.onResponse?.(message as AssistantMessage);
					guardModelReply(message as AssistantMessage, waitingForOwner);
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
			section("apps", () => agent.apps?.text() ?? Promise.resolve(undefined)),
			section("skills", () => agent.skills?.() ?? Promise.resolve(undefined)),
			// Before the bot's own memory: it changes only when the owner shares or removes a note.
			section("shared", () => agent.memory?.shared() ?? Promise.resolve(undefined)),
			// Last: it changes the most, and the provider's cached prefix ends before it.
			section("memory", () => agent.memory?.own() ?? Promise.resolve(undefined)),
		],
	});
}
