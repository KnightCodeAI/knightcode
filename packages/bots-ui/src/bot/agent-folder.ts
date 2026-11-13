// Import from another agent app's folder (OpenClaw, Hermes) or a zip of it, read on this device: nothing is uploaded
// until the owner has reviewed the preview and pressed Create. Only the files named here are opened; settings and
// secret files (.env, auth and config files, keys) are never read. The result is a recipe for the existing preview.
// A skill's folder comes with it: the files beside its SKILL.md (not hidden, not secret-looking) go into the recipe.
import type { Recipe } from "@knightcode/bots-protocol";
import { frontmatter, isSkillFile, SKILL_FILE_MAX, skillRoots, skillsFromFiles } from "../skills/skill-files.ts";

const FILE_MAX = 1024 * 1024;
const FILES_MAX = 400;
const SKILLS_MAX = 100;
const LOGS_MAX = 30;
const ENTRY_MAX = 2_000;

const base = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const INSTRUCTION_FILES = ["IDENTITY.md", "SOUL.md", "AGENTS.md", "TOOLS.md"];
const MEMORY_FILES = ["USER.md", "MEMORY.md"];

/** Whether `path` (forward slashes) is one of the files an import reads. */
export function wanted(path: string): boolean {
	const name = base(path);
	if (path.split("/").some((part) => part === "node_modules" || part === ".git")) return false;
	if ([...INSTRUCTION_FILES, ...MEMORY_FILES, "HEARTBEAT.md", "SKILL.md"].includes(name)) return true;
	if (/(^|\/)memor(y|ies)\/[^/]+\.md$/i.test(path)) return true;
	return /(^|\/)cron\/jobs\.json$/i.test(path);
}

export interface FolderImport {
	recipe: Recipe;
	/** Which app the folder looks like it came from. */
	source: "OpenClaw" | "Hermes" | "another app";
	/** What the owner should check or finish after creating the bot. */
	checklist: string[];
}

/** The shortest path ending in `name`: the top-level one when a folder holds several (profiles, other agents). */
function find(files: Map<string, string>, name: string): string | undefined {
	const paths = [...files.keys()]
		.filter((path) => base(path) === name && !/(^|\/)skills\//.test(path))
		.sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
	const text = paths[0] === undefined ? undefined : files.get(paths[0])?.trim();
	return text || undefined;
}

/** `key: value` fields between the leading `---` marks (block scalars too), and the text after them. */
export { frontmatter };

/**
 * One memory file as separate facts: Hermes separates entries with a line holding "§"; otherwise each list item is a
 * fact (with its heading for context), and loose paragraphs are facts of their own.
 */
export function memoryEntries(text: string): string[] {
	const clean = (entry: string) => entry.replace(/\s+/g, " ").trim().slice(0, ENTRY_MAX);
	if (/^\s*§\s*$/m.test(text))
		return text
			.split(/^\s*§\s*$/m)
			.map(clean)
			.filter(Boolean);
	const out: string[] = [];
	let heading = "";
	let open: string | undefined;
	const close = () => {
		if (open?.trim()) out.push(clean(heading ? `${heading}: ${open}` : open));
		open = undefined;
	};
	for (const line of text.split(/\r?\n/)) {
		const title = /^#{1,6}\s+(.*)$/.exec(line);
		const item = /^\s{0,3}[-*+]\s+(.*)$/.exec(line);
		if (title) {
			close();
			// The file's own title ("# MEMORY.md", "# User") says nothing about a fact.
			heading = /^#\s/.test(line) ? "" : title[1]!.trim().replace(/:$/, "");
		} else if (item) {
			close();
			open = item[1]!;
		} else if (!line.trim()) close();
		else if (!/^<!--.*-->$/.test(line.trim())) open = open === undefined ? line.trim() : `${open} ${line.trim()}`;
	}
	close();
	return out.filter((entry) => entry.replace(/[^\p{L}\p{N}]/gu, "").length > 2);
}

type Job = Record<string, unknown>;
const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);

/** A cron job's schedule in words, whatever shape the app wrote it in. */
function scheduleWords(job: Job): string {
	const schedule = job.schedule ?? job.cron ?? job.when;
	if (typeof schedule === "string") return `Schedule: ${schedule}`;
	if (schedule && typeof schedule === "object") {
		const s = schedule as Record<string, unknown>;
		const zone = text(s.tz) ?? text(s.timezone) ?? text(s.timeZone);
		const cron = text(s.expr) ?? text(s.cron) ?? text(s.expression);
		if (cron) return `Schedule: ${cron}${zone ? ` (${zone})` : ""}`;
		if (typeof s.everyMs === "number") return `Every ${Math.round(s.everyMs / 60_000)} minutes`;
		const every = text(s.every) ?? text(s.interval);
		if (every) return `Every ${every}`;
		const at = text(s.at) ?? text(s.atMs) ?? (typeof s.atMs === "number" ? new Date(s.atMs).toISOString() : undefined);
		if (at) return `Once at ${at}`;
		const shown = text(s.display) ?? text(s.human);
		if (shown) return `Schedule: ${shown}`;
	}
	return "It ran on a schedule; set one here";
}

function routinesFrom(raw: string): Recipe["routines"] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return [];
	}
	const jobs = Array.isArray(parsed)
		? parsed
		: Array.isArray((parsed as { jobs?: unknown })?.jobs)
			? (parsed as { jobs: unknown[] }).jobs
			: [];
	const out: Recipe["routines"] = [];
	for (const entry of jobs) {
		if (!entry || typeof entry !== "object") continue;
		const job = entry as Job;
		const payload = (job.payload ?? {}) as Record<string, unknown>;
		const prompt =
			text(job.prompt) ??
			text(payload.message) ??
			text(payload.text) ??
			text(payload.prompt) ??
			text(job.message) ??
			text(job.task) ??
			text(job.command);
		if (!prompt) continue;
		const name = (text(job.name) ?? text(job.title) ?? prompt.split(/\s+/).slice(0, 6).join(" ")).slice(0, 80);
		const slug =
			name
				.toLowerCase()
				.replace(/[^a-z0-9]+/g, "-")
				.replace(/^-|-$/g, "") || `routine-${out.length + 1}`;
		out.push({
			name,
			slug,
			description: `${scheduleWords(job)}${job.enabled === false ? ". It was switched off." : ""}`,
			content: prompt,
		});
	}
	return out;
}

/**
 * A recipe from the folder's files (`files`: path to text, only `wanted` paths; `paths`: every path, for telling the
 * app; `skillFiles`: the bytes of the files inside skill folders, which come with their skills).
 */
export function recipeFromFiles(
	files: Map<string, string>,
	paths: readonly string[] = [...files.keys()],
	folderName = "",
	skillFiles: ReadonlyMap<string, Uint8Array> = new Map(),
): FolderImport {
	const has = (pattern: RegExp) => paths.some((path) => pattern.test(path));
	const source: FolderImport["source"] =
		has(/(^|\/)memories\/[^/]+\.md$/i) || has(/(^|\/)\.hermes(\/|$)/)
			? "Hermes"
			: has(/(^|\/)(AGENTS|IDENTITY)\.md$/) || has(/(^|\/)\.openclaw(\/|$)/) || has(/(^|\/)openclaw\.json$/)
				? "OpenClaw"
				: "another app";

	const identity = find(files, "IDENTITY.md");
	const named = identity
		? /^\s*[-*]?\s*\**Name:?\**:?\s*(.+)$/im.exec(identity)?.[1]?.replace(/[*_`]/g, "").trim()
		: undefined;
	// An unfilled template line ("(pick something you like)") is not a name.
	const name = (named && !/^[([_]/.test(named) ? named : folderName.replace(/^\./, "") || "Imported bot").slice(0, 60);
	const sections = INSTRUCTION_FILES.flatMap((file) => {
		const content = find(files, file);
		return content ? [`## ${file.replace(/\.md$/, "")}\n\n${content}`] : [];
	});

	const memory: Recipe["memory"] = MEMORY_FILES.flatMap((file) =>
		memoryEntries(find(files, file) ?? "").map((content) => ({ kind: "profile" as const, content })),
	);
	const logs = [...files.keys()]
		.filter((path) => /(^|\/)memory\/\d{4}-\d{2}-\d{2}[^/]*\.md$/.test(path))
		.sort((a, b) => base(b).localeCompare(base(a)));
	for (const path of logs.slice(0, LOGS_MAX)) {
		const content = files
			.get(path)!
			.trim()
			.slice(0, ENTRY_MAX * 4);
		if (content) memory.push({ kind: "log", createdAt: `${base(path).slice(0, 10)}T00:00:00.000Z`, content });
	}

	const skillPaths = [...files.keys()].filter((path) => base(path) === "SKILL.md").sort();
	const skills: Recipe["skills"] = [];
	const seen = new Set<string>();
	// Each skill's folder as read: its other files, by the folder's path.
	const folders = new Map(
		skillsFromFiles(
			new Map([
				...skillFiles,
				...[...files]
					.filter(([path]) => base(path) === "SKILL.md")
					.map(([path, text]) => [path, new TextEncoder().encode(text)] as const),
			]),
		).map((found) => [found.root, found]),
	);
	let skippedFiles = 0;
	for (const path of skillPaths) {
		const { fields, body } = frontmatter(files.get(path)!);
		const folder = path.split("/").at(-2) ?? "skill";
		const skillName = (fields.name || folder)
			.toLowerCase()
			.replace(/[^a-z0-9-]+/g, "-")
			.replace(/^-|-$/g, "")
			.slice(0, 64);
		if (!skillName || !body || seen.has(skillName) || skills.length >= SKILLS_MAX) continue;
		seen.add(skillName);
		const own = folders.get(path.slice(0, path.length - "SKILL.md".length));
		skippedFiles += own?.skipped ?? 0;
		skills.push({
			name: skillName,
			description: (fields.description ?? "").slice(0, 300),
			content: body,
			...(own?.files.length ? { files: own.files } : {}),
		});
	}

	const routines = [...files.keys()]
		.filter((path) => /(^|\/)cron\/jobs\.json$/i.test(path))
		.sort()
		.flatMap((path) => routinesFrom(files.get(path)!));
	const heartbeat = find(files, "HEARTBEAT.md")
		?.split(/\r?\n/)
		.filter((line) => line.trim() && !/^\s*(#|<!--)/.test(line))
		.join("\n");
	if (heartbeat)
		routines.push({
			name: "Heartbeat check",
			slug: "heartbeat-check",
			description: "It ran on a timer every so often. Set a schedule here.",
			content: heartbeat,
		});

	const checklist: string[] = [];
	if (routines.length > 0)
		checklist.push(
			`Routines come without their schedules. After creating the bot, give ${routines.length === 1 ? "the routine" : `each of the ${routines.length}`} a schedule.`,
		);
	const withFiles = skills.filter((skill) => skill.files?.length).length;
	if (withFiles > 0)
		checklist.push(
			`${withFiles === 1 ? "1 skill comes" : `${withFiles} skills come`} with ${withFiles === 1 ? "its" : "their"} files (references, scripts, assets). A bot runs a script only on its computer.`,
		);
	if (skippedFiles > 0)
		checklist.push(
			`${skippedFiles === 1 ? "1 file" : `${skippedFiles} files`} beside the skills ${skippedFiles === 1 ? "was" : "were"} left out: hidden, secret-looking, larger than 1 MB, or past a skill's 100 files.`,
		);
	if (skillPaths.length > skills.length)
		checklist.push(
			`Only ${skills.length} of ${skillPaths.length} skills were read (same names are read once, up to ${SKILLS_MAX}).`,
		);
	if (logs.length > LOGS_MAX) checklist.push(`Only the newest ${LOGS_MAX} of ${logs.length} daily notes were read.`);
	checklist.push("Connected apps, chat apps and sign-ins are not copied. Connect them again here.");
	checklist.push("Settings and secret files (.env, keys, sign-ins) were not read.");

	return {
		recipe: { profile: { name, description: sections.join("\n\n") }, memory, skills, routines, plugins: [] },
		source,
		checklist,
	};
}

/** Whether anything an import can use was found. */
export const isEmptyImport = (found: FolderImport) =>
	!found.recipe.profile.description &&
	found.recipe.memory.length === 0 &&
	found.recipe.skills.length === 0 &&
	found.recipe.routines.length === 0;

// ─── Reading a picked folder or zip ───────────────────────────────────────────

const decoder = new TextDecoder();

/** What a picked folder or zip gave: the wanted files as text, every path, its name, and the files of its skills. */
export interface ReadAgent {
	files: Map<string, string>;
	paths: string[];
	name: string;
	skillFiles: Map<string, Uint8Array>;
}

/** Files read from all skill folders together, at most: a skill keeps 100 of 10 MB, and there are up to 100 skills. */
const SKILL_READ_FILES_MAX = 1_000;
const SKILL_READ_BYTES_MAX = 50 * 1024 * 1024;

/** The wanted files of a folder picked with a directory input. */
export async function readFolder(picked: readonly File[]): Promise<ReadAgent> {
	const files = new Map<string, string>();
	const skillFiles = new Map<string, Uint8Array>();
	const paths = picked.map((file) => (file.webkitRelativePath || file.name).replace(/\\/g, "/"));
	const roots = skillRoots(paths);
	let skillBytes = 0;
	for (const [index, file] of picked.entries()) {
		const path = paths[index]!;
		if (
			base(path) !== "SKILL.md" &&
			isSkillFile(path, roots) &&
			file.size <= SKILL_FILE_MAX &&
			skillFiles.size < SKILL_READ_FILES_MAX &&
			skillBytes + file.size <= SKILL_READ_BYTES_MAX
		) {
			skillFiles.set(path, new Uint8Array(await file.arrayBuffer()));
			skillBytes += file.size;
		}
		if (files.size >= FILES_MAX || !wanted(path) || file.size > FILE_MAX) continue;
		files.set(path, await file.text());
	}
	return { files, paths, name: paths[0]?.split("/")[0] ?? "", skillFiles };
}

async function inflate(bytes: Uint8Array): Promise<Uint8Array> {
	const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * The wanted files of a zip, read from its directory at the end. Only stored and deflated entries, each at most 1 MB
 * unpacked (by the directory's own count, checked again after unpacking); encrypted and oversized entries are skipped.
 */
export async function readZip(bytes: Uint8Array, zipName = ""): Promise<ReadAgent> {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let end = -1;
	for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 22 - 65_535); at--)
		if (view.getUint32(at, true) === 0x06054b50) {
			end = at;
			break;
		}
	if (end < 0) throw new Error("This is not a zip file.");
	const count = view.getUint16(end + 10, true);
	let at = view.getUint32(end + 16, true);
	const files = new Map<string, string>();
	const skillFiles = new Map<string, Uint8Array>();
	const paths: string[] = [];
	// The directory first: which folders are skills is known only once every path is.
	const entries: { path: string; flags: number; method: number; packed: number; size: number; local: number }[] = [];
	for (let index = 0; index < count && at + 46 <= bytes.length && view.getUint32(at, true) === 0x02014b50; index++) {
		const nameLength = view.getUint16(at + 28, true);
		const entry = {
			flags: view.getUint16(at + 8, true),
			method: view.getUint16(at + 10, true),
			packed: view.getUint32(at + 20, true),
			size: view.getUint32(at + 24, true),
			local: view.getUint32(at + 42, true),
			path: decoder.decode(bytes.subarray(at + 46, at + 46 + nameLength)).replace(/\\/g, "/"),
		};
		at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
		if (entry.path.endsWith("/")) continue;
		paths.push(entry.path);
		entries.push(entry);
	}
	const roots = skillRoots(paths);
	let skillBytes = 0;
	const unpack = async ({ flags, method, packed, size, local }: (typeof entries)[number], max: number) => {
		if ((method !== 0 && method !== 8) || (flags & 1) !== 0 || size > max || packed > max || local + 30 > bytes.length)
			return undefined;
		const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
		const data = bytes.subarray(start, start + packed);
		const plain = method === 0 ? data : await inflate(data).catch(() => undefined);
		return plain && plain.length <= max ? plain : undefined;
	};
	for (const entry of entries) {
		const { path } = entry;
		if (
			base(path) !== "SKILL.md" &&
			isSkillFile(path, roots) &&
			skillFiles.size < SKILL_READ_FILES_MAX &&
			skillBytes + entry.size <= SKILL_READ_BYTES_MAX
		) {
			const plain = await unpack(entry, SKILL_FILE_MAX);
			if (plain) {
				skillFiles.set(path, plain);
				skillBytes += plain.length;
			}
		}
		if (!wanted(path) || files.size >= FILES_MAX) continue;
		const plain = await unpack(entry, FILE_MAX);
		if (plain) files.set(path, decoder.decode(plain));
	}
	const top = new Set(paths.map((path) => path.split("/")[0]));
	return {
		files,
		paths,
		name: top.size === 1 && paths.some((path) => path.includes("/")) ? [...top][0]! : zipName.replace(/\.zip$/i, ""),
		skillFiles,
	};
}
