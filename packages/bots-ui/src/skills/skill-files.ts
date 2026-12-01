// A skill's files on this device: where an added file goes, how a file is shown, and reading files and zips into the
// uploads the Worker takes. The Worker checks every path and limit again; these checks only say so sooner.
import type { SkillFile, SkillFileUpload } from "@knightcode/bots-protocol";

/** As the Worker's limits (apps/bots/src/skills/files.ts). */
export const SKILL_FILE_MAX = 1024 * 1024;
export const SKILL_FILES_MAX = 100;
export const SKILL_BYTES_MAX = 10 * 1024 * 1024;

/** The folders of an Agent Skills folder, in the order they are shown. */
export const SKILL_FOLDERS = [
	{ id: "references", title: "References", hint: "Read by the bot when a step needs them." },
	{ id: "scripts", title: "Scripts", hint: "Run on the bot's computer." },
	{ id: "assets", title: "Assets", hint: "Templates, images and fonts the bot uses." },
	{ id: "", title: "Beside the steps", hint: "Read or used as the steps say." },
] as const;
export type SkillFolder = (typeof SKILL_FOLDERS)[number]["id"];

/** The group a path is shown in. */
export const folderOf = (path: string): SkillFolder => {
	const first = path.split("/")[0]!;
	return path.includes("/") && (first === "references" || first === "scripts" || first === "assets") ? first : "";
};

export const sizeText = (bytes: number) =>
	bytes < 1024
		? `${bytes} B`
		: bytes < 1024 * 1024
			? `${Math.max(1, Math.round(bytes / 1024))} KB`
			: `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

export type FileLook = "text" | "code" | "image" | "binary";
const CODE = /\.(py|sh|bash|js|mjs|cjs|ts|rb|pl|ps1|go|rs|java|c|cpp|h|json|ya?ml|toml|xml|html|css|sql)$/i;
const IMAGE = /\.(png|jpe?g|gif|webp|svg|ico)$/i;
export const lookOf = (path: string): FileLook =>
	IMAGE.test(path)
		? "image"
		: CODE.test(path)
			? "code"
			: /\.(md|txt|csv|tsv|rst|log)$/i.test(path) || !/\.[^/]+$/.test(path)
				? "text"
				: "binary";

export const imageType = (path: string) => {
	const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
	return ext === "svg"
		? "image/svg+xml"
		: ext === "jpg"
			? "image/jpeg"
			: ext === "ico"
				? "image/x-icon"
				: `image/${ext}`;
};

/**
 * Why `path` cannot be a file of the skill, or undefined when it can: the same rules the Worker keeps (relative, no
 * "." or "..", no SKILL.md), said in words for the field.
 */
export function pathProblem(path: string): string | undefined {
	const clean = path.trim();
	if (!clean) return "Give the file a name.";
	if (clean.startsWith("/") || /^[a-z]:/i.test(clean) || clean.includes("\\"))
		return "Use a path inside the skill's folder, like references/notes.md.";
	if (clean.split("/").some((part) => !part || part === "." || part === ".."))
		return "Use a path inside the skill's folder, like references/notes.md.";
	if (clean.toLowerCase() === "skill.md") return "SKILL.md is the skill's steps; write them above.";
	if (clean.length > 200) return "A file path is at most 200 characters.";
	return undefined;
}

/** `bytes` as text when they are UTF-8 text, else undefined. */
export function decodeText(bytes: Uint8Array): string | undefined {
	if (bytes.includes(0)) return undefined;
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return undefined;
	}
}

export function toBase64(bytes: Uint8Array): string {
	let binary = "";
	for (let start = 0; start < bytes.length; start += 0x8000)
		binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
	return btoa(binary);
}

export const fromBase64 = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

/** One file as the Worker takes it: text as is, anything else base64. */
export function toUpload(path: string, bytes: Uint8Array): SkillFileUpload {
	const text = decodeText(bytes);
	return text === undefined ? { path, content: toBase64(bytes), encoding: "base64" } : { path, content: text };
}

export const uploadSize = (upload: SkillFileUpload) =>
	upload.encoding === "base64"
		? Math.floor((upload.content.length * 3) / 4) - (upload.content.match(/=+$/)?.[0].length ?? 0)
		: new TextEncoder().encode(upload.content).length;

export const uploadBytes = (upload: SkillFileUpload) =>
	upload.encoding === "base64" ? fromBase64(upload.content) : new TextEncoder().encode(upload.content);

/** Why a set of files is too much for one skill, or undefined. */
export function limitProblem(files: readonly SkillFile[]): string | undefined {
	const large = files.find((file) => file.size > SKILL_FILE_MAX);
	if (large) return `${large.path} is ${sizeText(large.size)}; a skill file is at most 1 MB.`;
	if (files.length > SKILL_FILES_MAX) return `A skill holds at most ${SKILL_FILES_MAX} files.`;
	if (files.reduce((sum, file) => sum + file.size, 0) > SKILL_BYTES_MAX)
		return "A skill's files are at most 10 MB together.";
	return undefined;
}

/** A skill read from a folder or zip: its steps from SKILL.md and the other files of its folder. */
export interface SkillFolderImport {
	/** Its folder in what was read, ending in "/" ("" for the top). */
	root: string;
	name: string;
	description: string;
	content: string;
	files: SkillFileUpload[];
	/** Files of the folder left out (too large, too many, hidden). */
	skipped: number;
	/** Why its SKILL.md cannot be read as a skill (broken front matter): such a skill is not added. */
	problem?: string;
	/** Its SKILL.md says only a person starts it (disable-model-invocation). */
	ownerOnly?: boolean;
}

const SKIPPED_PART = /^(\..*|node_modules|__pycache__)$/;
/** Names that hold secrets, never read into a skill: keys, credentials, tokens, environment files. */
export const SECRET_NAME = /(^\.env|\.(pem|key|p12|pfx)$|^id_(rsa|ed25519|ecdsa)|credential|secret|token)/i;

/** The folders holding a SKILL.md among `paths`, each ending in "/" ("" for the top). */
export const skillRoots = (paths: Iterable<string>) =>
	[...paths]
		.filter((path) => /(^|\/)SKILL\.md$/i.test(path))
		.map((path) => path.slice(0, path.length - "SKILL.md".length));

/** Whether `path` is a file a skill folder import reads: inside a skill's folder, not hidden, not a secret. */
export const isSkillFile = (path: string, roots: readonly string[]) =>
	roots.some((root) => path.startsWith(root)) &&
	!path.split("/").some((part) => SKIPPED_PART.test(part) || SECRET_NAME.test(part));

/**
 * The fields between the leading `---` marks (top-level `key: value`, lower-cased keys; a value may go on over indented
 * lines, or be a block scalar: `>` folds its lines, `|` keeps them), and the text after them.
 */
export function frontmatter(text: string): { fields: Record<string, string>; body: string; problem?: string } {
	const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
	if (!match) {
		// An opening mark with no closing one is broken front matter, not a body that starts with a rule.
		if (/^---\r?\n/.test(text))
			return { fields: {}, body: text.trim(), problem: "its front matter has no closing ---" };
		return { fields: {}, body: text.trim() };
	}
	const lines = match[1]!.split(/\r?\n/);
	const fields: Record<string, string> = {};
	let problem: string | undefined;
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index]!;
		const pair = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
		if (!pair) {
			// Blank lines, comments and a value's indented lines are fine; anything else is not `key: value`.
			if (line.trim() !== "" && !line.trimStart().startsWith("#") && !/^\s/.test(line))
				problem ??= `front matter line ${index + 2} is not "key: value"`;
			continue;
		}
		let value = pair[2]!.trim();
		const style = /^([>|])[-+]?\d*$/.exec(value)?.[1];
		const more: string[] = [];
		while (
			index + 1 < lines.length &&
			(/^\s+\S/.test(lines[index + 1]!) ||
				(style !== undefined && lines[index + 1]!.trim() === "" && /^\s+\S/.test(lines[index + 2] ?? "")))
		)
			more.push(lines[++index]!.trim());
		if (style === "|") value = more.join("\n").trim();
		else if (style === ">") value = more.join(" ").replace(/\s+/g, " ").trim();
		else if (more.length) value = [value, ...more].join(" ").trim();
		if (style === undefined) problem ??= unclosed(pair[1]!, value);
		fields[pair[1]!.toLowerCase()] = value.replace(/^(["'])([\s\S]*)\1$/, "$2");
	}
	return { fields, body: text.slice(match[0].length).trim(), ...(problem ? { problem } : {}) };
}

/** A flow list or map, or a quoted string, that a value opens and never closes. */
function unclosed(key: string, value: string): string | undefined {
	const quote = /^["']/.exec(value)?.[0];
	if (quote && (value.length < 2 || !value.endsWith(quote))) return `"${key}" opens a quote it never closes`;
	if (!/^[[{]/.test(value)) return undefined;
	let depth = 0;
	for (const char of value) depth += char === "[" || char === "{" ? 1 : char === "]" || char === "}" ? -1 : 0;
	return depth === 0 ? undefined : `"${key}" opens a ${value[0]} it never closes`;
}

/**
 * The skills in a set of files keyed by path (a picked folder or the entries of a zip): every folder holding a SKILL.md
 * is one skill, and the files below it (but not inside a deeper skill's folder) are its files.
 */
export function skillsFromFiles(files: ReadonlyMap<string, Uint8Array>): SkillFolderImport[] {
	const roots = [...files.keys()]
		.filter((path) => /(^|\/)SKILL\.md$/i.test(path))
		.map((path) => path.slice(0, path.length - "SKILL.md".length))
		.sort((a, b) => a.localeCompare(b));
	return roots.flatMap((root) => {
		const text = decodeText(files.get(`${root}SKILL.md`) ?? files.get(`${root}skill.md`) ?? new Uint8Array());
		if (text === undefined) return [];
		const { fields, body, problem } = frontmatter(text);
		const folder = root.replace(/\/$/, "").split("/").pop() ?? "";
		const name = (fields.name || folder || "skill").trim().slice(0, 80);
		const deeper = roots.filter((other) => other !== root && other.startsWith(root));
		const out: SkillFileUpload[] = [];
		let skipped = 0;
		let total = 0;
		for (const [path, bytes] of [...files].sort(([a], [b]) => a.localeCompare(b))) {
			if (!path.startsWith(root) || deeper.some((other) => path.startsWith(other))) continue;
			const inside = path.slice(root.length);
			if (inside.toLowerCase() === "skill.md") continue;
			if (
				inside.split("/").some((part) => SKIPPED_PART.test(part) || SECRET_NAME.test(part)) ||
				pathProblem(inside) ||
				bytes.length > SKILL_FILE_MAX ||
				out.length >= SKILL_FILES_MAX ||
				total + bytes.length > SKILL_BYTES_MAX
			) {
				skipped++;
				continue;
			}
			total += bytes.length;
			out.push(toUpload(inside, bytes));
		}
		return [
			{
				root,
				name,
				description: (fields.description ?? "").replace(/\s+/g, " ").slice(0, 300),
				content: body,
				files: out,
				skipped,
				...(problem ? { problem } : {}),
				...(/^(true|yes|on|1)$/i.test((fields["disable-model-invocation"] ?? "").trim()) ? { ownerOnly: true } : {}),
			},
		];
	});
}

/** A picked folder's files (from `<input webkitdirectory>`), keyed by their path inside it. */
export async function readPickedFolder(picked: readonly File[]): Promise<Map<string, Uint8Array>> {
	const files = new Map<string, Uint8Array>();
	for (const file of picked) {
		const path = (file.webkitRelativePath || file.name).replace(/\\/g, "/");
		if (file.size > SKILL_FILE_MAX * 4 || path.split("/").some((part) => part === "node_modules" || part === ".git"))
			continue;
		files.set(path, new Uint8Array(await file.arrayBuffer()));
		if (files.size > 2_000) break;
	}
	return files;
}

async function inflate(bytes: Uint8Array): Promise<Uint8Array> {
	const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** A zip's files, read from its central directory: stored and deflated entries only, each at most 4 MB unpacked. */
export async function readZipFiles(bytes: Uint8Array): Promise<Map<string, Uint8Array>> {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let end = -1;
	for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 65_557); at--)
		if (view.getUint32(at, true) === 0x06054b50) {
			end = at;
			break;
		}
	if (end < 0) throw new Error("This is not a zip file.");
	const count = view.getUint16(end + 10, true);
	let at = view.getUint32(end + 16, true);
	const files = new Map<string, Uint8Array>();
	for (let index = 0; index < count && index < 2_000; index++) {
		if (view.getUint32(at, true) !== 0x02014b50) break;
		const flags = view.getUint16(at + 8, true);
		const method = view.getUint16(at + 10, true);
		const packed = view.getUint32(at + 20, true);
		const size = view.getUint32(at + 24, true);
		const nameLength = view.getUint16(at + 28, true);
		const extra = view.getUint16(at + 30, true);
		const comment = view.getUint16(at + 32, true);
		const local = view.getUint32(at + 42, true);
		const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength)).replace(/\\/g, "/");
		at += 46 + nameLength + extra + comment;
		// Folders, encrypted entries and other packings are left out.
		if (name.endsWith("/") || size > SKILL_FILE_MAX * 4 || (method !== 0 && method !== 8) || (flags & 1) !== 0)
			continue;
		if (name.split("/").some((part) => part === "__MACOSX" || part === "node_modules" || part === ".git")) continue;
		const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
		const data = bytes.subarray(start, start + packed);
		const plain = method === 0 ? data : await inflate(data).catch(() => undefined);
		if (plain && plain.length === size) files.set(name, plain);
	}
	return files;
}
