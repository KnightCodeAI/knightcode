// A skill's files (Agent Skills folders): references the bot reads when it needs them, scripts it runs on its computer,
// assets it copies. They live beside the skills table in the user object, so a skill's scope, sharing and deletion
// cover its files too. Paths are relative to the skill's folder; nothing here ever runs a file.
import type { SkillFile, SkillFileUpload } from "@knightcode/bots-protocol";

/** One file: well under a Durable Object SQLite value's 2 MB. */
export const SKILL_FILE_MAX = 1024 * 1024;
export const SKILL_FILES_MAX = 100;
/** All of one skill's files together. */
export const SKILL_BYTES_MAX = 10 * 1024 * 1024;
const PATH_MAX = 200;

export function createSkillFilesTable(sql: SqlStorage): void {
	sql.exec(`CREATE TABLE IF NOT EXISTS skill_files (
		skill_id TEXT NOT NULL,
		path TEXT NOT NULL,
		body BLOB NOT NULL,
		size INTEGER NOT NULL,
		PRIMARY KEY (skill_id, path)
	)`);
}

/**
 * `path` as stored: forward slashes, relative, no "." or ".." parts, no hidden or control characters, and never the
 * skill's own SKILL.md (that is its steps). Throws with a sentence the owner can act on.
 */
export function skillFilePath(path: string): string {
	const clean = path.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+/g, "/");
	const parts = clean.split("/");
	if (!clean || clean.startsWith("/") || /^[a-z]:/i.test(clean)) throw new Error(`"${path}" is not a path inside the skill's folder.`);
	if (parts.some((part) => !part || part === "." || part === "..")) throw new Error(`"${path}" is not a path inside the skill's folder.`);
	if (/[\u0000-\u001f\u007f]/.test(clean)) throw new Error(`"${path}" has characters a file name cannot have.`);
	if (clean.length > PATH_MAX) throw new Error(`A file path is at most ${PATH_MAX} characters.`);
	if (clean.toLowerCase() === "skill.md") throw new Error("SKILL.md is the skill's steps; edit them above instead.");
	return clean;
}

/** The bytes of an upload; throws when base64 does not decode. */
export function uploadBytes(file: SkillFileUpload): Uint8Array {
	if (file.encoding !== "base64") return new TextEncoder().encode(file.content);
	try {
		return Uint8Array.from(atob(file.content.replace(/\s+/g, "")), (char) => char.charCodeAt(0));
	} catch {
		throw new Error(`"${file.path}" did not arrive whole (bad base64).`);
	}
}

/** The text of `bytes` when they are UTF-8 text (no NUL bytes); undefined for anything else. */
export function textOf(bytes: Uint8Array): string | undefined {
	if (bytes.includes(0)) return undefined;
	try {
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
	} catch {
		return undefined;
	}
}

export function toBase64(bytes: Uint8Array): string {
	let binary = "";
	for (let start = 0; start < bytes.length; start += 0x8000) binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
	return btoa(binary);
}

export function listSkillFiles(sql: SqlStorage, skillId: string): SkillFile[] {
	return sql
		.exec<{ path: string; size: number }>("SELECT path, size FROM skill_files WHERE skill_id = ? ORDER BY path", skillId)
		.toArray()
		.map((row) => ({ path: row.path, size: row.size }));
}

/** Every skill's file list at once, for listing many skills. */
export function allSkillFiles(sql: SqlStorage): Map<string, SkillFile[]> {
	const out = new Map<string, SkillFile[]>();
	for (const row of sql.exec<{ skill_id: string; path: string; size: number }>("SELECT skill_id, path, size FROM skill_files ORDER BY path").toArray()) {
		const list = out.get(row.skill_id) ?? [];
		list.push({ path: row.path, size: row.size });
		out.set(row.skill_id, list);
	}
	return out;
}

export function readSkillFile(sql: SqlStorage, skillId: string, path: string): Uint8Array | undefined {
	const row = sql.exec<{ body: ArrayBuffer }>("SELECT body FROM skill_files WHERE skill_id = ? AND path = ?", skillId, skillFilePath(path)).toArray()[0];
	return row ? new Uint8Array(row.body) : undefined;
}

/** Adds or replaces one file, within the per-file, per-skill count and per-skill size limits. */
export function putSkillFile(sql: SqlStorage, skillId: string, path: string, body: Uint8Array): SkillFile {
	const clean = skillFilePath(path);
	if (body.byteLength > SKILL_FILE_MAX) throw new Error(`"${clean}" is ${megabytes(body.byteLength)}; a skill file is at most ${megabytes(SKILL_FILE_MAX)}.`);
	const others = listSkillFiles(sql, skillId).filter((file) => file.path !== clean);
	// A folder and a file cannot share a name: "scripts" and "scripts/run.py" would not both fit on a disk.
	if (others.some((file) => file.path.startsWith(`${clean}/`) || clean.startsWith(`${file.path}/`))) throw new Error(`"${clean}" clashes with a folder or file of the same name.`);
	if (others.length >= SKILL_FILES_MAX) throw new Error(`A skill holds at most ${SKILL_FILES_MAX} files.`);
	const total = others.reduce((sum, file) => sum + file.size, 0) + body.byteLength;
	if (total > SKILL_BYTES_MAX) throw new Error(`A skill's files are at most ${megabytes(SKILL_BYTES_MAX)} together.`);
	sql.exec(
		"INSERT OR REPLACE INTO skill_files (skill_id, path, body, size) VALUES (?, ?, ?, ?)",
		skillId,
		clean,
		body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
		body.byteLength,
	);
	return { path: clean, size: body.byteLength };
}

export function deleteSkillFile(sql: SqlStorage, skillId: string, path: string): void {
	sql.exec("DELETE FROM skill_files WHERE skill_id = ? AND path = ?", skillId, skillFilePath(path));
}

export function deleteSkillFiles(sql: SqlStorage, skillId: string): void {
	sql.exec("DELETE FROM skill_files WHERE skill_id = ?", skillId);
}

const megabytes = (bytes: number) => (bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(bytes % (1024 * 1024) ? 1 : 0)} MB` : `${Math.ceil(bytes / 1024)} KB`);
