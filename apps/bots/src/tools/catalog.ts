// The bot's tools as one durable extension, "bots-core" (spec section 5): a short core list the model always sees,
// everything else deferred behind tool_search (connectors and skills join that set in Part 3). Its prompt sections
// carry the owner's instructions first (stable), then the knowledge files, and the memory index with open work last.
// A beforeRequest hook shortens old exchanges by rule before any paid summary (spec section 6). Outside text (web
// pages here; email, webhooks and other bots in Part 3) marks the run, and a marked run's notes are labelled and its
// settings changes refused (spec section 24).
import { askedOwner, guardModelReply, reasoningGuard } from "../bot/model-reply.ts";
import type { FileRef, SkillFile } from "@knightcode/bots-protocol";
import { defineExtension, defineTool, type Extension, GenerationTask, hook, section, type ToolRegistration } from "@knightcode/durable";
import type { ExecutionEnv } from "@knightcode/durable/env";
import { createToolSearchExtension } from "@knightcode/durable/tool-search";
import { createBashTool, createEditTool, createReadTool, createWriteTool } from "@knightcode/durable/tools";
import { type Gate, githubCommentTool, sendEmailTool } from "../bot/action-tools.ts";
import { type ComputerAccess, computerTools } from "../computer/browser-tools.ts";
import { lit, num, obj, opt, str, union } from "@knightcode/schema";
import { shortenOldMessages } from "../memory/context-rules.ts";
import { historyTools } from "../memory/history-tools.ts";
import { memoryText, sharedText } from "../memory/index-file.ts";
import type { BotMemory } from "../memory/memory.ts";
import { type HelpDocs, helpTool } from "./help-skill.ts";
import { imageTool } from "./image-tool.ts";
import type { RepeatGuard } from "./repeat-guard.ts";
import { type BotSettings, type SettingsStore, type UpdateRules, updateBotTool } from "./settings-tool.ts";
import { webTools } from "./web-fetch.ts";

/**
 * The visible tool definitions may take at most this much of every request. Raised from 6 KB when pages and the
 * computer's screen tools became visible: a bot that has to search for them answers in text instead. Raised from 9 KB
 * for set_status, which only helps when the bot sees it without searching.
 */
export const TOOL_BUDGET_BYTES = 9.5 * 1024;

export interface Knowledge {
	list(): Promise<FileRef[]>;
	/** The file's text, or undefined when there is no knowledge file by that name. */
	read(name: string): Promise<string | undefined>;
}

/** The skills this bot may use (the owner's, its own and its apps'): one line each in the prompt, read when used. */
export interface Skills {
	list(): Promise<{ name: string; description: string; files?: number }[]>;
	/** The skill's steps, its files and when it last changed; undefined when the bot has no skill by that name. */
	read(name: string): Promise<{ name: string; content: string; files: SkillFile[]; updatedAt: number } | undefined>;
	readFile(name: string, path: string): Promise<Uint8Array | undefined>;
}

export interface BotToolDeps {
	skills?: Skills;
	settings: SettingsStore;
	memory: BotMemory;
	knowledge: Knowledge;
	help: HelpDocs;
	/** Present only when one of the user's providers has an image model. */
	image?: Parameters<typeof imageTool>[0];
	/** Runs after update_bot changes a setting. */
	settingsChanged?: (settings: BotSettings, before: BotSettings) => Promise<void>;
	/** Why the bot cannot take a new name (another of the owner's bots has it), or undefined. */
	nameRefused?: (name: string) => Promise<string | undefined>;
	/** Each model response, for the usage page (provider usage reports). */
	/** Undefined when this run may use the computer now; otherwise what the tool answers instead (it asked, or refused). */
	computerAllowed?: () => Promise<string | undefined>;
	onResponse?: (message: { provider?: string; model?: string; usage?: { input?: number; output?: number; cost?: { total?: number } } }) => void;
	/** What chat may change right now: the outside mark and the user's models. */
	settingsRules?: () => UpdateRules;
	/** More of the bot's tools: messaging other bots, helpers, and (for a manager) the management tools. */
	extraTools?: ToolRegistration[];
	/** Decides and records outward actions (send_email and, with Part 3's channels and connectors, the rest). */
	gate?: Gate;
	/** Outside-text provenance of the current run. */
	provenance?: { outside(): boolean; enter(source: "web"): Promise<void> };
	/** Present only when the owner gave this bot computer access. */
	computer?: ComputerAccess;
	/** The owner's command variables (vault), exported into every `bash` command the bot runs. */
	commandVariables?: () => Promise<Record<string, string>>;
	/** The owner's IANA time zone, when the account has one. */
	timeZone?: () => Promise<string | undefined>;
	/** Notes the owner shared with all their bots ("Share with all my bots"). */
	sharedNotes?: () => Promise<{ name: string; description: string; body: string }[]>;
	/** Refuses a call the bot keeps repeating with the same result. */
	repeats?: RepeatGuard;
	/** Tools the owner turned off for this bot. */
	disabled?: () => readonly string[];
	/** The apps this bot uses, and the owner's other connected apps it could ask to use (use_app). */
	apps?: () => Promise<AppsView>;
	/** Every tool before the owner's choices are applied, for the settings screen. */
	onTools?: (tools: readonly ToolRegistration[]) => void;
}

export interface AppsView {
	mine: { id: string; name: string; connected: boolean }[];
	/** Connected to the owner's account, not turned on for this bot. */
	others: { id: string; name: string }[];
}

/**
 * Which apps the bot may use, so a request to act "through my Gmail" is never quietly done another way: an app the
 * owner connected but this bot lacks is asked for with use_app; one nobody connected is reported.
 */
export function appsText(view: AppsView): string {
	const list = (names: string[]) => names.join(", ");
	return [
		view.mine.length
			? `Apps you use (load their tools with tool_search): ${list(view.mine.map((app) => (app.connected ? app.name : `${app.name} (the owner must reconnect it)`)))}.`
			: "You use no apps yet.",
		...(view.others.length
			? [`Connected to the owner's account but not turned on for you: ${list(view.others.map((app) => app.name))}. To use one, load use_app with tool_search and call it; the owner approves it first.`]
			: []),
		"When the owner asks you to act through an app you cannot use, say so plainly and offer use_app or ask them to connect it with Connect apps; never do it another way instead. send_email sends from your own address, never from the owner's mailbox.",
	].join("\n");
}

/** A bot always reads and narrows its own settings: this one cannot be turned off. */
export const ALWAYS_ON = ["update_bot"];

const KNOWLEDGE_MAX = 50_000;
const text = (value: string, isError = false) => ({ output: [{ type: "text" as const, text: value }], ...(isError ? { isError } : {}) });

/** The line beside the bot's face while it works; the chat shows the run's latest call (socket.ts runningActivity). */
const statusTool = defineTool({
	name: "set_status",
	description: 'Tell the owner in a few words what you are doing ("Resuming the Axis load") as longer work starts or moves on.',
	parameters: obj({ status: str() }),
	execute: async () => text("Shown."),
});

function memoryTools(memory: BotMemory, outside: () => boolean) {
	return [
		defineTool({
			name: "save_note",
			description: "Remember one fact for later chats. Reuse a name to correct a note.",
			parameters: obj({
				name: str({ description: "short-kebab-name" }),
				description: str({ description: "one line" }),
				body: str(),
				type: opt(union([lit("fact"), lit("preference"), lit("decision"), lit("reference")])),
			}),
			// A note written while outside text is in play waits for the owner to keep it (and is labelled when shared).
			execute: async (args) => {
				const note = await memory.notes.write({ ...args, outside: outside() });
				return text(
					note.pending
						? `Saved ${note.name}, but you read outside text in this run, so it waits for the owner to keep it before you can use it. Mention it to them.`
						: `Saved ${note.name}.`,
				);
			},
		}),
		defineTool({
			name: "forget_note",
			description: "Forget a note for good, when it is wrong or the owner asks you to forget something. Name it as the notes list does.",
			deferred: true,
			parameters: obj({ name: str() }),
			execute: async (args) => {
				const note = memory.notes.get(args.name.trim());
				if (!note) return text(`No note called ${args.name}.`, true);
				await memory.notes.delete(note.name);
				return text(`Forgot ${note.name}.`);
			},
		}),
		defineTool({
			name: "open_work",
			description:
				"Your task list for work that takes several steps or runs: open items stay in front of you every turn until done, and the owner sees them. list; add (text); done or remove (item, its number in the list).",
			deferred: true,
			parameters: obj({
				action: union([lit("list"), lit("add"), lit("done"), lit("remove")]),
				text: opt(str()),
				item: opt(num({ description: "The item's number, as list shows it" })),
			}),
			execute: async (args) => {
				const open = () => memory.openWork.list().filter((entry) => !entry.done);
				const listed = () => {
					const items = open();
					return items.length ? items.map((entry, index) => `${index + 1}. ${entry.text}`).join("\n") : "Nothing open.";
				};
				if (args.action === "list") return text(listed());
				if (args.action === "add") {
					const value = args.text?.trim();
					if (!value) return text("Say what the item is.", true);
					if (open().length >= 30) return text("Your list has 30 open items; finish or remove some first.", true);
					await memory.openWork.add(value.slice(0, 300));
					return text(`Added.\n${listed()}`);
				}
				const target = args.item === undefined ? undefined : open()[Math.floor(args.item) - 1];
				if (!target) return text(`No item ${args.item ?? ""}.\n${listed()}`, true);
				if (args.action === "done") await memory.openWork.complete(target.id);
				else await memory.openWork.remove(target.id);
				return text(`${args.action === "done" ? "Done" : "Removed"}: ${target.text}\n${listed()}`);
			},
		}),
	];
}

/** Where a skill's folder goes in the bot's home on its computer. */
export const skillFolderName = (name: string) =>
	name.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[-.]+|-+$/g, "") || "skill";

const sizeText = (bytes: number) =>
	bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
/** Files the bot reads through read_skill; anything else (scripts, assets) is for its computer. */
const isReference = (path: string) => path.startsWith("references/") || /\.(md|txt)$/i.test(path);
/** Holds the version of the skill a folder on the computer was copied from. */
const MARKER = ".knightcode-skill";
const clip = (body: string) => (body.length > KNOWLEDGE_MAX ? `${body.slice(0, KNOWLEDGE_MAX)}\n…(truncated)` : body);

function decodeText(bytes: Uint8Array): string | undefined {
	if (bytes.includes(0)) return undefined;
	try {
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
	} catch {
		return undefined;
	}
}

type ToolContext = Parameters<ExecutionEnv["writeFile"]>[2];
type SkillRead = NonNullable<Awaited<ReturnType<Skills["read"]>>>;

/**
 * Puts the skill's files in `~/skills/<name>/` on the bot's computer, once per version of the skill: a marker file
 * holds the version copied, and a newer version replaces the folder. Scripts are made executable. Returns the folder.
 */
async function copyToComputer(env: ExecutionEnv, skills: Skills, skill: SkillRead, context: ToolContext): Promise<string> {
	const dir = `${env.cwd.replace(/\/+$/, "")}/skills/${skillFolderName(skill.name)}`;
	const marker = await env.readTextFile(`${dir}/${MARKER}`, context);
	if (marker.ok && marker.value.trim() === String(skill.updatedAt)) return dir;
	await env.exec(["rm", "-rf", dir], undefined, context);
	for (const file of skill.files) {
		const bytes = await skills.readFile(skill.name, file.path);
		if (!bytes) continue;
		const written = await env.writeFile(`${dir}/${file.path}`, bytes, context);
		if (!written.ok) throw new Error(`${file.path} could not be written`);
	}
	const runnable = skill.files
		.filter((file) => file.path.startsWith("scripts/") || /\.(sh|py|js|mjs|ts|rb|pl)$/i.test(file.path))
		.map((file) => `${dir}/${file.path}`);
	if (runnable.length) await env.exec(["chmod", "+x", ...runnable], undefined, context);
	await env.writeFile(`${dir}/${MARKER}`, String(skill.updatedAt), context);
	return dir;
}

function skillTool(skills: Skills, computer: { allowed?: () => Promise<string | undefined> } | undefined) {
	return defineTool({
		name: "read_skill",
		description:
			"Read one of your skills by name before doing what it describes. A skill may come with files (references, scripts, " +
			"assets): read_skill lists them, puts scripts and assets on your computer when you have one, and reads one file when " +
			"you pass its path as `file`.",
		deferred: true,
		parameters: obj({ name: str(), file: opt(str({ description: "a path from the skill's file list, e.g. references/forms.md" })) }),
		execute: async ({ name, file }, api, context) => {
			const skill = await skills.read(name);
			if (skill === undefined) {
				const names = (await skills.list().catch(() => [])).map((candidate) => candidate.name);
				return text(`No skill named ${name}.${names.length ? ` Your skills: ${names.slice(0, 30).join(", ")}.` : ""}`, true);
			}
			const env = computer ? (api as { env?: ExecutionEnv } | undefined)?.env : undefined;
			const needsComputer = skill.files.some((entry) => !isReference(entry.path));
			// Scripts and assets are for the computer; a skill of references alone never starts it.
			let dir: string | undefined;
			let unavailable: string | undefined;
			if (env && needsComputer) {
				unavailable = await computer?.allowed?.();
				if (!unavailable)
					dir = await copyToComputer(env, skills, skill, context).catch((error: unknown) => {
						unavailable = `Its files could not be put on your computer (${error instanceof Error ? error.message : String(error)}); read them with read_skill and \`file\`.`;
						return undefined;
					});
			}
			if (file !== undefined) {
				const path = file.trim().replace(/^\.\//, "");
				if (!skill.files.some((entry) => entry.path === path))
					return text(`${skill.name} has no file ${path}. Its files: ${skill.files.map((entry) => entry.path).join(", ") || "none"}.`, true);
				const bytes = await skills.readFile(skill.name, path);
				if (!bytes) return text(`${path} could not be read.`, true);
				const body = decodeText(bytes);
				if (body === undefined) return text(`${path} is a binary file (${sizeText(bytes.byteLength)})${dir ? `; it is on your computer at ${dir}/${path}` : ""}.`);
				return text(clip(body));
			}
			// Steps written for Claude Code or pi name their folder this way.
			const steps = dir ? skill.content.replaceAll("${CLAUDE_SKILL_DIR}", dir).replaceAll("${SKILL_DIR}", dir) : skill.content;
			if (skill.files.length === 0) return text(clip(steps));
			const where = dir
				? `Its folder on your computer is ${dir}: paths in the steps are inside it, and its scripts are ready to run with bash.`
				: (unavailable ??
					`Read a file with read_skill and its path as \`file\`.${needsComputer && !env ? " Its scripts and assets need a computer, which you do not have; tell the owner when a step needs one." : ""}`);
			return text(
				[clip(steps), "", "---", `Files in ${skill.name} (${skill.files.length}):`, ...skill.files.map((entry) => `- ${entry.path} (${sizeText(entry.size)})`), where].join("\n"),
			);
		},
	});
}

function knowledgeTool(knowledge: Knowledge) {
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

/** Today's date where the owner is, and their time zone for anything the bot schedules. */
export function todayText(zone: string, now = new Date()): string {
	// A zone the runtime does not know reads as UTC rather than dropping the section.
	const timeZone = (() => {
		try {
			new Intl.DateTimeFormat("en", { timeZone: zone });
			return zone;
		} catch {
			return "UTC";
		}
	})();
	const day = new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(now);
	return `The owner's time zone is ${timeZone}; today there is ${day}. Give dates and times in it, and pass it as timeZone when you schedule.`;
}

/** What the bot can do beyond chat, said once in the prompt so it reaches for the right tool instead of replying in text. */
export function abilitiesText(computer: boolean): string {
	return [
		"How you work:",
		"- Pages: when the owner asks for a page, dashboard, report, tracker or anything they will look at again, build it with save_page (HTML, shown in the app) instead of writing it into chat. Gather the data first.",
		'- Charts in chat: write a ```chart block holding JSON {"kind":"bar"|"line"|"area"|"pie","title":"…","labels":["…"],"series":[{"name":"…","values":[1,2]}]}; the app draws it, and chat apps get it as a picture. Never draw charts in text.',
		...(computer
			? [
					"- Your computer: a Linux desktop (Chrome, a terminal, Python with uv, Node, git, gh, pandoc) that you and the owner share, with your own home folder; files in /home/shared are shared with the owner's other bots. The owner can watch your screen and take control.",
					"- Websites: use browser_navigate, browser_snapshot (page text plus element refs) and browser_act on your visible Chrome. For anything that is not a web page, take a computer_screenshot and use computer_act. Run commands with bash.",
					"- Show your work: after a step the owner would want to see (a page you opened, a result on screen), call show_screen with a one-line caption; it posts the screenshot in the chat. To hand the owner a file you made or downloaded, attach it with share_file (find it with tool_search). Keep the owner posted with one short sentence when a task takes several steps.",
					"- When a site needs the owner (a sign-in you do not have, a CAPTCHA, a code sent to their phone), ask them to take control with request_takeover instead of guessing.",
				]
			: []),
		"- Outward actions (email, apps, GitHub, Slack) go through the owner's approval rules; when one waits for approval, carry on and tell the owner.",
		"- Before saying you have (or lack) a skill, routine or app, check with list_abilities (find it with tool_search); keep your own skills current with save_skill.",
	].join("\n");
}

/** Every tool of the bot, the visible ones first. */
export function botTools(deps: BotToolDeps): ToolRegistration[] {
	const all = allTools(deps);
	deps.onTools?.(all);
	const off = new Set((deps.disabled?.() ?? []).filter((name) => !ALWAYS_ON.includes(name)));
	const tools = all.filter((tool) => !off.has(tool.name));
	return deps.repeats ? tools.map((tool) => deps.repeats!.wrap(tool)) : tools;
}

function allTools(deps: BotToolDeps): ToolRegistration[] {
	return [
		updateBotTool(deps.settings, deps.settingsChanged, () => deps.settingsRules?.() ?? {}, deps.nameRefused),
		statusTool,
		...memoryTools(deps.memory, () => deps.provenance?.outside() ?? false),
		...historyTools(deps.memory.history),
		knowledgeTool(deps.knowledge), ...(deps.skills ? [skillTool(deps.skills, deps.computer ? { allowed: deps.computerAllowed } : undefined)] : []),
		...webTools(() => deps.provenance?.enter("web") ?? Promise.resolve(), Boolean(deps.computer)),
		...(deps.gate ? [sendEmailTool(deps.gate), githubCommentTool(deps.gate)] : []),
		...(deps.extraTools ?? []),
		helpTool(deps.help),
		...(deps.image && deps.image.available.length > 0 ? [imageTool(deps.image)] : []),
		// Shell and files run on the bot's computer (the harness's env), the browser and desktop through the bridge.
		...(deps.computer
			? [
					(() => {
						const bash = createBashTool(
							deps.commandVariables
								? { prepare: async (execution) => void Object.assign(execution.env, await deps.commandVariables!()) }
								: undefined,
						);
						// Bots reached for this when asked to run something on the owner's own PC.
						return {
							...bash,
							description: `${bash.description} It runs on your own cloud computer, never the owner's; for the owner's own computer use run_on_my_computer.`,
						};
					})(),
					createReadTool(),
					createWriteTool(),
					// The largest definition; bots that edit code load it through tool_search.
					{ ...createEditTool(), deferred: true as const },
					...computerTools(deps.computer),
				].map((tool) => guardComputerTool(tool as ToolRegistration, deps.computerAllowed))
			: []),
	] as ToolRegistration[];
}

/**
 * A computer tool that runs only while `allowed` says so: in a run outside text started or entered, the computer is used
 * within the run's grant (computer.use) or once the owner allows it; otherwise the tool answers with `allowed`'s text.
 */
export function guardComputerTool(tool: ToolRegistration, allowed: (() => Promise<string | undefined>) | undefined): ToolRegistration {
	if (!allowed) return tool;
	const execute = tool.execute as (...args: unknown[]) => unknown;
	return {
		...tool,
		execute: (async (...args: unknown[]) => {
			const instead = await allowed();
			return instead === undefined ? execute(...args) : { output: [{ type: "text", text: instead }], isError: true };
		}) as ToolRegistration["execute"],
	} as ToolRegistration;
}

/** The bot's extensions: its own tools and sections, and tool search over the deferred ones. */
export function botExtensions(deps: BotToolDeps): { core: Extension; toolSearch: Extension } {
	const reasoning = reasoningGuard();
	let waitingForOwner = false;
	return {
		core: defineExtension({
			name: "bots-core",
			tools: botTools(deps),
			hooks: [
				hook(GenerationTask, {
					beforeRequest: (request) => {
						waitingForOwner = askedOwner(request.messages as readonly { role: string; content?: unknown }[]);
						return { messages: reasoning.messages(shortenOldMessages(request.messages)) };
					},
					afterResponse: (message) => {
						reasoning.response(message);
						guardModelReply(message, waitingForOwner);
						return deps.onResponse?.(message);
					},
				}),
			],
			sections: [
				// First and stable: the owner's instructions, as the bot's settings hold them now.
				section("bot", () => {
					const settings = deps.settings.read();
					const lines = [
						`You are ${settings.name}${settings.purpose ? `, ${settings.purpose}` : ""}.`,
						...(settings.instructions ? ["", settings.instructions] : []),
					];
					return lines.join("\n");
				}),
				section("knowledge", async () => {
					const files = await deps.knowledge.list().catch(() => []);
					return files.length > 0
						? `Your knowledge files (read one with read_knowledge):\n${files.map((file) => `- ${file.name}`).join("\n")}`
						: undefined;
				}),
				section("abilities", () => abilitiesText(deps.computer !== undefined)),
				section("apps", async () => {
					const view = await deps.apps?.().catch(() => undefined);
					return view ? appsText(view) : undefined;
				}),
				section("skills", async () => {
					const skills = (await deps.skills?.list().catch(() => [])) ?? [];
					return skills.length > 0
						? // read_skill is deferred: saying where to find it saves a failed call and a search of the computer.
							`Your skills (before using one, load read_skill with tool_search and read the skill; one with files lists them there):\n${skills
								.slice(0, 50)
								.map((skill) => `- ${skill.name}: ${skill.description.slice(0, 200)}${skill.files ? ` (${skill.files} file${skill.files === 1 ? "" : "s"})` : ""}`)
								.join("\n")}`
						: undefined;
				}),
				// Before the bot's own memory: it changes only when the owner shares or removes a note.
				section("shared", async () => sharedText((await deps.sharedNotes?.().catch(() => [])) ?? [])),
				// Last: it changes the most, and the provider's cached prefix ends before it.
				section("memory", () => memoryText(deps.memory.notes, deps.memory.openWork)),
				// After memory: it changes once a day. Without it the bot guesses the date and schedules in UTC.
				section("today", async () => todayText((await deps.timeZone?.().catch(() => undefined)) || "UTC")),
			],
		}),
		toolSearch: createToolSearchExtension(),
	};
}

/** What the model sees of each offered tool, as sent: name, description and parameters. */
export function visibleToolDefinitions(tools: readonly ToolRegistration[]): { name: string; description: string; parameters: unknown }[] {
	return tools
		.filter((tool) => !tool.deferred)
		.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters }));
}

/** The bytes the visible definitions take as JSON. */
export const visibleToolBytes = (tools: readonly ToolRegistration[]) =>
	new TextEncoder().encode(JSON.stringify(visibleToolDefinitions(tools))).length;
