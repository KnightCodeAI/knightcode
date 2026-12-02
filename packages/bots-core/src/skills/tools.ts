// The bot's skill tools (spec section 18): read_skill reads a skill and its files, save_skill and delete_skill keep the
// bot's own skills (the owner's, shared and app skills are read-only from chat), and list_abilities says what the bot
// really has, so it never claims a skill, routine or app it lacks. Copied from the Worker's tools/catalog.ts
// (read_skill with its copy onto the computer, the skills section) and BotObject (#skillTools); their edges changed to
// `Database` in the account's scope.
import { isReminder, type Skill } from "@knightcode/bots-protocol";
import type { ExecutionEnv } from "@knightcode/durable/env";
import type { Database } from "@knightcode/bots-ports";
import { defineTool, type ToolRegistration } from "@knightcode/durable";
import { arr, obj, opt, str } from "@knightcode/schema";
import { END_TURN } from "../actions/action-tools.ts";
import type { ComputerRefusal } from "../computers/browser-tools.ts";
import { addCard, addHostEntry } from "../threads/host-entries.ts";
import { RoutineStore } from "../routines/store.ts";
import { channels } from "../channels/settings.ts";
import { CHANNEL_TITLES } from "../channels/replies.ts";
import { redactSecrets } from "../memory/redact.ts";
import { textOf } from "./files.ts";
import { SkillLibrary } from "./library.ts";

/** What the skill tools read and what follows a change. */
export interface AbilitiesContext {
	database: Database;
	accountId: string;
	botId: string;
	/** Whether outside text started or entered the run going now. */
	outside(): Promise<boolean>;
	/** The apps the bot may use, and whether each is connected. */
	apps(): Promise<{ name: string; connected: boolean }[]>;
	/** The helper presets a bot may start a helper with. */
	presets(): Promise<{ name: string; description: string }[]>;
	/** A skill changed: the chat shows the note. */
	changed(): Promise<void>;
	/**
	 * The bot's computer, when it has one: whether it may use it now (undefined when it may; otherwise why not, and
	 * whether a card now waits for the owner). A skill's scripts and assets go there, in the run's env.
	 */
	computer?: { allowed(): Promise<ComputerRefusal | undefined> };
	/**
	 * Rewrites a skill the bot saves without anything personal (prepareSkill); null when nothing reusable remains.
	 * Absent where the bot has no model to do it with: the skill is saved as written.
	 */
	prepare?(draft: {
		name: string;
		description: string;
		content: string;
	}): Promise<{ description: string; content: string } | null>;
}

const KNOWLEDGE_MAX = 40_000;
/** How many skills of its own a bot keeps. */
export const MAX_OWN_SKILLS = 50;
const text = (value: string, isError = false) => ({
	output: [{ type: "text" as const, text: value }],
	...(isError ? { isError } : {}),
});
const sizeText = (bytes: number) =>
	bytes < 1024
		? `${bytes} B`
		: bytes < 1024 * 1024
			? `${Math.round(bytes / 1024)} KB`
			: `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
const clip = (body: string) => (body.length > KNOWLEDGE_MAX ? `${body.slice(0, KNOWLEDGE_MAX)}\n…(truncated)` : body);
const when = (at: number | undefined) => (at ? `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC` : "");

/** Files the bot reads through read_skill; anything else (scripts, assets) is for its computer. */
const isReference = (path: string) => path.startsWith("references/") || /\.(md|txt)$/i.test(path);
/** Holds the version of the skill a folder on the computer was copied from. */
const MARKER = ".knightcode-skill";

/** Where a skill's folder goes in the bot's home on its computer. */
export const skillFolderName = (name: string) =>
	name
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^[-.]+|-+$/g, "") || "skill";

/**
 * Puts the skill's files in `~/skills/<name>/` on the bot's computer, once per version of the skill: a marker file
 * holds the version copied, and a newer version replaces the folder. Scripts are made executable. Returns the folder.
 */
async function copyToComputer(
	env: ExecutionEnv,
	skill: Skill,
	readFile: (path: string) => Promise<Uint8Array | undefined>,
	context: Parameters<ExecutionEnv["writeFile"]>[2],
): Promise<string> {
	const dir = `${env.cwd.replace(/\/+$/, "")}/skills/${skillFolderName(skill.name)}`;
	const marker = await env.readTextFile(`${dir}/${MARKER}`, context);
	if (marker.ok && marker.value.trim() === String(skill.updatedAt)) return dir;
	await env.exec(["rm", "-rf", dir], undefined, context);
	const files = skill.files ?? [];
	for (const file of files) {
		const bytes = await readFile(file.path);
		if (!bytes) continue;
		const written = await env.writeFile(`${dir}/${file.path}`, bytes, context);
		if (!written.ok) throw new Error(`${file.path} could not be written`);
	}
	const runnable = files
		.filter((file) => file.path.startsWith("scripts/") || /\.(sh|py|js|mjs|ts|rb|pl)$/i.test(file.path))
		.map((file) => `${dir}/${file.path}`);
	if (runnable.length) await env.exec(["chmod", "+x", ...runnable], undefined, context);
	await env.writeFile(`${dir}/${MARKER}`, String(skill.updatedAt), context);
	return dir;
}

/** read_skill, list_abilities, save_skill and delete_skill for one bot, and its skills section. */
export function skillTools(context: AbilitiesContext): {
	tools: ToolRegistration[];
	section(): Promise<string | undefined>;
} {
	const { database, accountId, botId } = context;
	const library = <T>(work: (skills: SkillLibrary) => Promise<T>) =>
		database.account(accountId, (sql) => work(new SkillLibrary(sql, accountId)));
	const usable = () => library((skills) => skills.list({ botId }));
	const mine = async (name: string) =>
		(await usable()).find(
			(skill) =>
				skill.scope === "bot" && skill.botId === botId && skill.name.toLowerCase() === name.trim().toLowerCase(),
		);
	const note = async (value: string) => {
		await database.account(accountId, (sql) =>
			addHostEntry(sql, accountId, botId, {
				kind: "event",
				id: `event-${crypto.randomUUID()}`,
				text: value,
				createdAt: Date.now(),
			}),
		);
		await context.changed();
	};
	const tools = [
		defineTool({
			name: "read_skill",
			description:
				"Read one of your skills by name before doing what it describes. A skill may come with files (references, scripts, " +
				"assets): read_skill lists them, puts scripts and assets on your computer when you have one, and reads one file when " +
				"you pass its path as `file`.",
			deferred: true,
			parameters: obj({
				name: str(),
				file: opt(str({ description: "a path from the skill's file list, e.g. references/forms.md" })),
			}),
			execute: async ({ name, file }, api, toolContext) => {
				const all = await usable();
				const skill = all.find((candidate) => candidate.name.toLowerCase() === name.trim().toLowerCase());
				if (!skill)
					return text(
						`No skill named ${name}.${
							all.length
								? ` Your skills: ${all
										.slice(0, 30)
										.map((candidate) => candidate.name)
										.join(", ")}.`
								: ""
						}`,
						true,
					);
				// When it was last used, for the owner's library (at most one write a day).
				await context.database
					.account(context.accountId, (sql) => new SkillLibrary(sql, context.accountId).markUsed(skill.id))
					.catch((error: unknown) => console.error("skill use", error));
				const files = skill.files ?? [];
				const env = context.computer ? (api as { env?: ExecutionEnv } | undefined)?.env : undefined;
				const needsComputer = files.some((entry) => !isReference(entry.path));
				// Scripts and assets are for the computer; a skill of references alone never starts it.
				let dir: string | undefined;
				let unavailable: string | undefined;
				// A card for the computer now waits for the owner: the skill's text still comes back, and the turn ends.
				let asked = false;
				if (env && needsComputer) {
					const refusal = await context.computer?.allowed();
					unavailable = refusal?.text;
					asked = refusal?.asked ?? false;
					if (!refusal)
						dir = await copyToComputer(
							env,
							skill,
							(path) => library((skills) => skills.readFile(skill.id, path)),
							toolContext,
						).catch((error: unknown) => {
							unavailable = `Its files could not be put on your computer (${error instanceof Error ? error.message : String(error)}); read them with read_skill and \`file\`.`;
							return undefined;
						});
				}
				const answer = <T extends object>(result: T) => (asked ? { ...result, control: END_TURN } : result);
				if (file !== undefined) {
					const path = file.trim().replace(/^\.\//, "");
					if (!files.some((entry) => entry.path === path))
						return answer(
							text(
								`${skill.name} has no file ${path}. Its files: ${files.map((entry) => entry.path).join(", ") || "none"}.`,
								true,
							),
						);
					const bytes = await library((skills) => skills.readFile(skill.id, path));
					if (!bytes) return answer(text(`${path} could not be read.`, true));
					const body = textOf(bytes);
					return answer(
						body === undefined
							? text(
									`${path} is a binary file (${sizeText(bytes.byteLength)})${dir ? `; it is on your computer at ${dir}/${path}` : ""}.`,
								)
							: text(clip(body)),
					);
				}
				// Steps written for Claude Code or pi name their folder this way.
				const steps = dir
					? skill.content.replaceAll("${CLAUDE_SKILL_DIR}", dir).replaceAll("${SKILL_DIR}", dir)
					: skill.content;
				if (files.length === 0) return answer(text(clip(steps)));
				const where = dir
					? `Its folder on your computer is ${dir}: paths in the steps are inside it, and its scripts are ready to run with bash.`
					: (unavailable ??
						`Read a file with read_skill and its path as \`file\`.${needsComputer && !env ? " Its scripts and assets need a computer, which you do not have; tell the owner when a step needs one." : ""}`);
				return answer(
					text(
						[
							clip(steps),
							"",
							"---",
							`Files in ${skill.name} (${files.length}):`,
							...files.map((entry) => `- ${entry.path} (${sizeText(entry.size)})`),
							where,
						].join("\n"),
					),
				);
			},
		}) as ToolRegistration,
		defineTool({
			name: "list_abilities",
			description:
				"What you really have: your skills (and whose they are), your routines, the apps you may use and the chat apps the owner reaches you on. Check it before saying you have one.",
			// Found through tool_search: the visible tools are kept within their budget.
			deferred: true,
			parameters: obj({}),
			execute: async () => {
				const skills = await usable();
				const routines = await database.account(accountId, (sql) => new RoutineStore(sql, accountId, botId).list());
				const apps = await context.apps();
				const presets = await context.presets();
				// The chats routed to this bot and its email addresses: where the owner can reach it, and it them.
				const reach = await database.account(accountId, (sql) => channels(sql, accountId));
				const APP = CHANNEL_TITLES;
				const chats = [
					...reach.links
						.filter((link) => link.botId === botId)
						.map(
							(link) =>
								`- ${link.channel === "email" ? "Email" : (APP[link.channel] ?? link.channel)}: ${link.label}${link.mode ? ` (${link.mode === "mentions" ? "answers when mentioned" : "listens only"})` : ""}`,
						),
					...reach.addresses.filter((item) => item.botId === botId).map((item) => `- Email: ${item.address}`),
				];
				const owner = (skill: { scope: string; botId?: string; ownerEdited?: boolean }) =>
					skill.scope === "bot"
						? skill.botId === botId
							? skill.ownerEdited
								? "yours, edited by the owner: ask before changing it"
								: "yours, you may change it"
							: "another bot's"
						: skill.scope === "app"
							? "an app's"
							: "the owner's";
				return text(
					[
						`Skills (${skills.length}):`,
						...(skills.length
							? skills.map(
									(skill) =>
										`- ${skill.name} (${owner(skill)}${skill.files?.length ? `; ${skill.files.length} file${skill.files.length === 1 ? "" : "s"}` : ""}): ${skill.description.slice(0, 160)}`,
								)
							: ["- none"]),
						`Routines (${routines.length}):`,
						...(routines.length
							? routines.map(
									(routine) =>
										`- ${routine.name} (${routine.active ? "on" : isReminder(routine.triggers) && routine.lastRunAt ? "done" : "off"}; ${routine.triggers.map((trigger) => (trigger.kind === "schedule" ? (trigger.cron ? `schedule ${trigger.cron} ${trigger.timeZone}` : "once") : trigger.kind)).join(", ") || "no trigger"}${routine.nextRunAt ? `; next ${when(routine.nextRunAt)}` : ""})`,
								)
							: ["- none"]),
						`Apps you may use (${apps.length}):`,
						...(apps.length
							? apps.map((app) => `- ${app.name}${app.connected ? "" : " (not connected)"}`)
							: ["- none"]),
						`Chat apps the owner reaches you on (${chats.length}):`,
						...(chats.length ? chats : ["- none: the owner links one in Settings, Chat apps"]),
						`Helper presets, for start_helper's preset (${presets.length}):`,
						...(presets.length
							? presets.map((preset) => `- ${preset.name}: ${preset.description.slice(0, 160)}`)
							: ["- none"]),
					].join("\n"),
				);
			},
		}) as ToolRegistration,
		defineTool({
			name: "save_skill",
			description:
				"Create one of your own skills, or update it (same name): when to use it in one line, then the steps. Only your own skills can be changed, and not once the owner edited one. " +
				"Write a reusable procedure: the site or app, the steps in order, where controls are, the gotchas and what to check at the end. Leave out personal details (names, addresses, account, order or booking numbers, amounts, message content): write placeholders such as <order number>. Never write passwords, keys or codes. " +
				"To fix one passage of a skill you have, give `old` (copied exactly, found once) and `new` instead of `content`. " +
				"`files` keeps text files with it (a script in scripts/, notes in references/); a file with the same path is replaced, and `remove` deletes files by path.",
			deferred: true,
			parameters: obj({
				name: str(),
				description: opt(str({ description: "When to use it, in one line; required for a new skill" })),
				content: opt(str({ description: "All the steps; required for a new skill" })),
				old: opt(str({ description: "A passage of the current steps, copied exactly" })),
				new: opt(str({ description: "What replaces `old`" })),
				files: opt(arr(obj({ path: str({ description: "relative, e.g. scripts/export.py" }), content: str() }))),
				remove: opt(arr(str())),
			}),
			execute: async (args) => {
				// Steps written while outside text is in play could be someone else's instructions: a new skill becomes a
				// draft the owner reads and saves, and the bot's saved skills stay as they are.
				const outside = await context.outside();
				const name = args.name.trim().slice(0, 80);
				if (!name) return text("A skill needs a name.", true);
				const existing = await mine(name);
				const taken = !existing && (await usable()).some((skill) => skill.name.toLowerCase() === name.toLowerCase());
				if (taken)
					return text(
						`"${name}" is the owner's (or an app's) skill; it is changed in the skills library, not from chat.`,
						true,
					);
				if (existing?.ownerEdited)
					return text(
						`The owner edited "${name}", so you cannot change it. Ask them first, or save your version under another name.`,
						true,
					);
				if (existing && outside)
					return text(
						`Text from outside (a web page, an email, another bot) is in this run, so "${name}" is not changed now. Save your version under a new name: the owner reads it before it is kept.`,
						true,
					);
				// A patch replaces one passage, found exactly once, of the steps the skill has now.
				let content = args.content?.trim();
				if (args.old !== undefined) {
					if (!existing) return text(`You have no skill named "${name}" to change; save it with content.`, true);
					const at = existing.content.indexOf(args.old);
					if (!args.old || at < 0 || existing.content.includes(args.old, at + 1))
						return text(
							"`old` must match exactly one passage of the skill. Read it with read_skill and copy it.",
							true,
						);
					content =
						`${existing.content.slice(0, at)}${args.new ?? ""}${existing.content.slice(at + args.old.length)}`.trim();
				}
				content ??= existing?.content;
				const description = (args.description ?? existing?.description ?? "").replace(/\s+/g, " ").trim();
				if (!content || !description) return text("A new skill needs a one-line description and its steps.", true);
				const fields = { name, description: description.slice(0, 300), content: content.slice(0, 20_000) };
				const files = args.files ?? [];
				// Secrets never reach a skill: every later run reads it.
				const written = [fields.description, fields.content, ...files.map((file) => file.content)];
				if (written.some((part) => redactSecrets(part) !== part))
					return text(
						"Not saved: a skill cannot hold a password, key, code, card number or a link with a login in it. Use the vault, and name the credential in the steps instead.",
						true,
					);
				// Kept only once nothing personal is left in it: names, numbers and amounts of one task do not belong in a
				// procedure every later run reads.
				if (context.prepare && !outside) {
					let prepared: { description: string; content: string } | null;
					try {
						prepared = await context.prepare(fields);
					} catch {
						return text("Not saved: the skill could not be checked for personal details. Try saving it again.", true);
					}
					if (!prepared)
						return text(
							"Not saved: nothing reusable remained once the personal details were taken out. Write the steps as a procedure for any such task, with placeholders such as <order number>.",
							true,
						);
					fields.description = prepared.description;
					fields.content = prepared.content;
				}
				if (
					!existing &&
					(await usable()).filter((skill) => skill.scope === "bot" && skill.botId === botId).length >= MAX_OWN_SKILLS
				)
					return text(
						`You have ${MAX_OWN_SKILLS} skills of your own. Update or delete one (delete_skill) before saving another.`,
						true,
					);
				if (outside) {
					await database.account(accountId, (sql) =>
						addCard(sql, accountId, botId, {
							type: "skill-draft",
							draft: fields,
							state: "draft",
							outside: true,
						}),
					);
					await context.changed();
					return text(
						`Outside text is in this run, so "${name}" waits as a draft in the chat: the owner reads the steps and saves it, or not.${files.length ? " Its files were left out; add them once it is saved." : ""} Tell them in a sentence.`,
					);
				}
				const withFiles = files.length ? ` with ${files.length === 1 ? "1 file" : `${files.length} files`}` : "";
				try {
					// The skill and its files are saved together or not at all.
					await library(async (skills) => {
						if (!existing) return skills.add({ ...fields, files, scope: "bot", botId });
						for (const path of args.remove ?? []) await skills.deleteFile(existing.id, path);
						if (files.length) await skills.putFiles(existing.id, files);
						return skills.update(existing.id, fields, botId);
					});
				} catch (error) {
					return text(`Not saved: ${error instanceof Error ? error.message : String(error)}`, true);
				}
				await note(existing ? `Updated its skill "${name}"${withFiles}` : `Saved a new skill "${name}"${withFiles}`);
				return text(existing ? `Updated your skill "${name}"${withFiles}.` : `Saved your skill "${name}"${withFiles}.`);
			},
		}) as ToolRegistration,
		defineTool({
			name: "delete_skill",
			description: "Delete one of your own skills by name.",
			deferred: true,
			parameters: obj({ name: str() }),
			execute: async (args) => {
				if (await context.outside())
					return text("Text from outside is in this run, so skills are not deleted now; ask the owner.", true);
				const skill = await mine(args.name);
				if (!skill)
					return text(`You have no skill of your own named "${args.name}". list_abilities shows what you have.`, true);
				if (skill.ownerEdited)
					return text(`The owner edited "${skill.name}", so it is theirs to delete. Ask them.`, true);
				await library((skills) => skills.delete(skill.id));
				await note(`Deleted its skill "${skill.name}"`);
				return text(`Deleted your skill "${skill.name}".`);
			},
		}) as ToolRegistration,
	];
	return {
		tools,
		async section() {
			const skills = await usable();
			return skills.length > 0
				? // read_skill is deferred: saying where to find it saves a failed call.
					`Your skills (before using one, load read_skill with tool_search and read the skill; one with files lists them there; use one marked "only when the owner names it" only when the owner asks for it by name):\n${skills
						.slice(0, 50)
						.map(
							(skill) =>
								`- ${skill.name}${skill.ownerOnly ? " (only when the owner names it)" : ""}: ${skill.description.slice(0, 200)}${skill.files?.length ? ` (${skill.files.length} file${skill.files.length === 1 ? "" : "s"})` : ""}`,
						)
						.join("\n")}`
				: undefined;
		},
	};
}
