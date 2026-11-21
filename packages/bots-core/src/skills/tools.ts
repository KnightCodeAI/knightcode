// The bot's skill tools (spec section 18): read_skill reads a skill and its files, save_skill and delete_skill keep the
// bot's own skills (the owner's, shared and app skills are read-only from chat), and list_abilities says what the bot
// really has, so it never claims a skill, routine or app it lacks. Copied from the Worker's tools/catalog.ts
// (read_skill, the skills section) and BotObject (#skillTools); their edges changed to `Database` in the account's
// scope. Putting a skill's scripts and assets on the bot's computer arrives with the computers topic; until then
// read_skill reads every file by path.
import { isReminder } from "@knightcode/bots-protocol";
import type { Database } from "@knightcode/bots-ports";
import { defineTool, type ToolRegistration } from "@knightcode/durable";
import { arr, obj, opt, str } from "@knightcode/schema";
import { addHostEntry } from "../threads/host-entries.ts";
import { RoutineStore } from "../routines/store.ts";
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
}

const KNOWLEDGE_MAX = 40_000;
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
				"assets): read_skill lists them and reads one file when you pass its path as `file`.",
			deferred: true,
			parameters: obj({
				name: str(),
				file: opt(str({ description: "a path from the skill's file list, e.g. references/forms.md" })),
			}),
			execute: async ({ name, file }) => {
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
				const files = skill.files ?? [];
				if (file !== undefined) {
					const path = file.trim().replace(/^\.\//, "");
					if (!files.some((entry) => entry.path === path))
						return text(
							`${skill.name} has no file ${path}. Its files: ${files.map((entry) => entry.path).join(", ") || "none"}.`,
							true,
						);
					const bytes = await library((skills) => skills.readFile(skill.id, path));
					if (!bytes) return text(`${path} could not be read.`, true);
					const body = textOf(bytes);
					return body === undefined
						? text(`${path} is a binary file (${sizeText(bytes.byteLength)}).`)
						: text(clip(body));
				}
				if (files.length === 0) return text(clip(skill.content));
				return text(
					[
						clip(skill.content),
						"",
						"---",
						`Files in ${skill.name} (${files.length}):`,
						...files.map((entry) => `- ${entry.path} (${sizeText(entry.size)})`),
						"Read a file with read_skill and its path as `file`.",
					].join("\n"),
				);
			},
		}) as ToolRegistration,
		defineTool({
			name: "list_abilities",
			description:
				"What you really have: your skills (and whose they are), your routines and the apps you may use. Check it before saying you have one.",
			// Found through tool_search: the visible tools are kept within their budget.
			deferred: true,
			parameters: obj({}),
			execute: async () => {
				const skills = await usable();
				const routines = await database.account(accountId, (sql) => new RoutineStore(sql, accountId, botId).list());
				const apps = await context.apps();
				const presets = await context.presets();
				const owner = (skill: { scope: string; botId?: string }) =>
					skill.scope === "bot"
						? skill.botId === botId
							? "yours, you may change it"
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
				"Create one of your own skills, or update it (same name): when to use it in one line, then the steps. Only your own skills can be changed. " +
				"`files` keeps text files with it (a script in scripts/, notes in references/); a file with the same path is replaced, and `remove` deletes files by path.",
			deferred: true,
			parameters: obj({
				name: str(),
				description: str(),
				content: str(),
				files: opt(arr(obj({ path: str({ description: "relative, e.g. scripts/export.py" }), content: str() }))),
				remove: opt(arr(str())),
			}),
			execute: async (args) => {
				// Steps written while outside text is in play could be someone else's instructions.
				if (await context.outside())
					return text(
						"Text from outside (a web page, an email, another bot) is in this run, so skills are not saved now; ask the owner.",
						true,
					);
				const name = args.name.trim().slice(0, 80);
				if (!name || !args.content.trim()) return text("A skill needs a name and its steps.", true);
				const existing = await mine(name);
				const taken = !existing && (await usable()).some((skill) => skill.name.toLowerCase() === name.toLowerCase());
				if (taken)
					return text(
						`"${name}" is the owner's (or an app's) skill; it is changed in the skills library, not from chat.`,
						true,
					);
				const fields = {
					name,
					description: args.description.replace(/\s+/g, " ").trim().slice(0, 300),
					content: args.content.trim().slice(0, 20_000),
				};
				const files = args.files ?? [];
				const withFiles = files.length ? ` with ${files.length === 1 ? "1 file" : `${files.length} files`}` : "";
				try {
					// The skill and its files are saved together or not at all.
					await library(async (skills) => {
						if (!existing) return skills.add({ ...fields, files, scope: "bot", botId });
						for (const path of args.remove ?? []) await skills.deleteFile(existing.id, path);
						if (files.length) await skills.putFiles(existing.id, files);
						return skills.update(existing.id, fields);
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
					`Your skills (before using one, load read_skill with tool_search and read the skill; one with files lists them there):\n${skills
						.slice(0, 50)
						.map(
							(skill) =>
								`- ${skill.name}: ${skill.description.slice(0, 200)}${skill.files?.length ? ` (${skill.files.length} file${skill.files.length === 1 ? "" : "s"})` : ""}`,
						)
						.join("\n")}`
				: undefined;
		},
	};
}
