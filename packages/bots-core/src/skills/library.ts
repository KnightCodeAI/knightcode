// The skills library (spec section 18): skills the user writes or adds are every bot's; a skill a bot saves is that
// bot's alone until the user shares it with all bots; an app's skills arrive with the app. Each skill may come with
// files (an Agent Skills folder). Copied from the Worker's skills/library.ts and the storage half of skills/files.ts;
// their edges changed from the user object's SQLite to `Sql` in the account's scope, file bodies as bytea (sent and read
// as base64, since `Sql` carries no bytes). Run a change that must be whole (a skill with its files) in one transaction.
import { readDoc, updateDoc } from "../account/docs.ts";
import type { Skill, SkillFile, SkillFileUpload, SkillRevision, SkillScope } from "@knightcode/bots-protocol";
import type { Sql } from "@knightcode/bots-ports";
import { SKILL_BYTES_MAX, SKILL_FILE_MAX, SKILL_FILES_MAX, skillFilePath, toBase64, uploadBytes } from "./files.ts";

export interface SkillInput {
	name: string;
	description: string;
	content: string;
	scope: SkillScope;
	botId?: string;
	appId?: string;
	/** Files that come with it; checked all together before anything is saved. */
	files?: SkillFileUpload[];
	/** Only the owner starts it: bots use it only when the owner names it. */
	ownerOnly?: boolean;
}

/** A refusal the owner can act on (a bad file, too many files, a skill that is not there). */
export class SkillError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SkillError";
	}
}

type Row = {
	id: string;
	name: string;
	description: string;
	content: string;
	scope: SkillScope;
	bot_id: string | null;
	app_id: string | null;
	owner_edited: boolean;
	owner_only: boolean;
	updated_at: string;
};

const toSkill = (row: Row, files: SkillFile[] = []): Skill => ({
	id: row.id,
	name: row.name,
	description: row.description,
	content: row.content,
	scope: row.scope,
	...(row.bot_id ? { botId: row.bot_id } : {}),
	...(row.app_id ? { appId: row.app_id } : {}),
	...(files.length ? { files } : {}),
	...(row.owner_edited ? { ownerEdited: true } : {}),
	...(row.owner_only ? { ownerOnly: true } : {}),
	updatedAt: Number(row.updated_at),
});

/** The account document holding when each skill was last read. */
const SKILL_USE = "skill-use";
const USE_EVERY_MS = 24 * 60 * 60 * 1000;
const withUse = (skill: Skill, used: Record<string, number>): Skill =>
	used[skill.id] ? { ...skill, usedAt: used[skill.id]! } : skill;

const refuse = <T>(work: () => T): T => {
	try {
		return work();
	} catch (error) {
		throw new SkillError(error instanceof Error ? error.message : String(error));
	}
};

/** Uploads as paths and bytes, refused as a whole when one is bad or they are too many or too large together. */
export function checkUploads(files: readonly SkillFileUpload[]): { path: string; body: Uint8Array }[] {
	return refuse(() => {
		const out = new Map<string, Uint8Array>();
		for (const file of files) out.set(skillFilePath(file.path), uploadBytes(file));
		if (out.size > SKILL_FILES_MAX) throw new Error(`A skill holds at most ${SKILL_FILES_MAX} files.`);
		let total = 0;
		for (const [path, body] of out) {
			if (body.byteLength > SKILL_FILE_MAX) throw new Error(`"${path}" is larger than a skill file may be (1 MB).`);
			total += body.byteLength;
		}
		if (total > SKILL_BYTES_MAX) throw new Error("A skill's files are at most 10 MB together.");
		return [...out].map(([path, body]) => ({ path, body }));
	});
}

/** One line, so a description cannot add lines to a prompt. */
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 300);

const megabytes = (bytes: number) =>
	bytes >= 1024 * 1024
		? `${(bytes / (1024 * 1024)).toFixed(bytes % (1024 * 1024) ? 1 : 0)} MB`
		: `${Math.ceil(bytes / 1024)} KB`;

async function listFiles(sql: Sql, skillId: string): Promise<SkillFile[]> {
	const { rows } = await sql.query<{ path: string; size: number }>(
		"SELECT path, size FROM skill_files WHERE skill_id = $1 ORDER BY path",
		[skillId],
	);
	return rows.map((row) => ({ path: row.path, size: row.size }));
}

/** Adds or replaces one file, within the per-file, per-skill count and per-skill size limits. */
async function putFile(
	sql: Sql,
	accountId: string,
	skillId: string,
	path: string,
	body: Uint8Array,
): Promise<SkillFile> {
	const clean = refuse(() => skillFilePath(path));
	if (body.byteLength > SKILL_FILE_MAX)
		throw new SkillError(
			`"${clean}" is ${megabytes(body.byteLength)}; a skill file is at most ${megabytes(SKILL_FILE_MAX)}.`,
		);
	const others = (await listFiles(sql, skillId)).filter((file) => file.path !== clean);
	// A folder and a file cannot share a name: "scripts" and "scripts/run.py" would not both fit on a disk.
	if (others.some((file) => file.path.startsWith(`${clean}/`) || clean.startsWith(`${file.path}/`)))
		throw new SkillError(`"${clean}" clashes with a folder or file of the same name.`);
	if (others.length >= SKILL_FILES_MAX) throw new SkillError(`A skill holds at most ${SKILL_FILES_MAX} files.`);
	const total = others.reduce((sum, file) => sum + file.size, 0) + body.byteLength;
	if (total > SKILL_BYTES_MAX)
		throw new SkillError(`A skill's files are at most ${megabytes(SKILL_BYTES_MAX)} together.`);
	await sql.query(
		"INSERT INTO skill_files (account_id, skill_id, path, body, size) VALUES ($1, $2, $3, decode($4, 'base64'), $5) ON CONFLICT (skill_id, path) DO UPDATE SET body = excluded.body, size = excluded.size",
		[accountId, skillId, clean, toBase64(body), body.byteLength],
	);
	return { path: clean, size: body.byteLength };
}

const touch = (sql: Sql, id: string) => sql.query("UPDATE skills SET updated_at = $1 WHERE id = $2", [Date.now(), id]);

/** One account's skills library. */
/** How many earlier versions of a skill are kept. */
export const SKILL_REVISIONS_KEPT = 20;

export class SkillLibrary {
	readonly #sql: Sql;
	readonly #accountId: string;

	constructor(sql: Sql, accountId: string) {
		this.#sql = sql;
		this.#accountId = accountId;
	}

	async add(input: SkillInput): Promise<Skill> {
		if (input.scope === "bot" && !input.botId) throw new SkillError("a bot skill needs its bot");
		const name = input.name.trim();
		if (!name) throw new SkillError("a skill needs a name");
		const files = checkUploads(input.files ?? []);
		const id = `skill_${crypto.randomUUID()}`;
		await this.#sql.query(
			"INSERT INTO skills (id, account_id, name, description, content, scope, bot_id, app_id, updated_at, owner_only) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
			[
				id,
				this.#accountId,
				name.slice(0, 80),
				oneLine(input.description),
				input.content.slice(0, 50_000),
				input.scope,
				input.scope === "bot" ? input.botId! : null,
				input.appId ?? null,
				Date.now(),
				input.ownerOnly === true,
			],
		);
		for (const file of files) await putFile(this.#sql, this.#accountId, id, file.path, file.body);
		return (await this.get(id))!;
	}

	async get(id: string): Promise<Skill | undefined> {
		const { rows } = await this.#sql.query<Row>("SELECT * FROM skills WHERE id = $1", [id]);
		return rows[0] && withUse(toSkill(rows[0], await listFiles(this.#sql, id)), await this.#used());
	}

	/** When each skill was last read, by id. */
	#used(): Promise<Record<string, number>> {
		return readDoc(this.#sql, this.#accountId, SKILL_USE, () => ({}) as Record<string, number>);
	}

	/** Notes that a bot read the skill now; a skill read earlier today is left as it was (one write a day at most). */
	async markUsed(id: string, now = Date.now()): Promise<void> {
		if (now - ((await this.#used())[id] ?? 0) < USE_EVERY_MS) return;
		await updateDoc(
			this.#sql,
			this.#accountId,
			SKILL_USE,
			() => ({}) as Record<string, number>,
			(used) => {
				used[id] = now;
			},
		);
	}

	/**
	 * Skills by scope. With `botId`, what that bot may use: every skill not scoped to a bot, plus its own bot skills;
	 * another bot's skills never appear.
	 */
	async list(filter: { scope?: SkillScope; botId?: string; q?: string } = {}): Promise<Skill[]> {
		const { rows: fileRows } = await this.#sql.query<{ skill_id: string; path: string; size: number }>(
			"SELECT skill_id, path, size FROM skill_files ORDER BY path",
		);
		const files = new Map<string, SkillFile[]>();
		for (const row of fileRows)
			files.set(row.skill_id, [...(files.get(row.skill_id) ?? []), { path: row.path, size: row.size }]);
		const { rows } = await this.#sql.query<Row>("SELECT * FROM skills ORDER BY name");
		const q = filter.q?.toLowerCase();
		const used = await this.#used();
		return rows
			.map((row) => withUse(toSkill(row, files.get(row.id)), used))
			.filter(
				(skill) =>
					(!filter.scope || skill.scope === filter.scope) &&
					(skill.scope !== "bot" || !filter.botId || skill.botId === filter.botId) &&
					(!q || skill.name.toLowerCase().includes(q) || skill.description.toLowerCase().includes(q)),
			);
	}

	/**
	 * Changes a skill. A change to its name, when to use it or its steps keeps the text it replaces as a version, with
	 * who made the change (`by`: "owner" or a bot's id); the newest SKILL_REVISIONS_KEPT are kept.
	 */
	async update(
		id: string,
		patch: Partial<Pick<SkillInput, "name" | "description" | "content" | "ownerOnly">>,
		by?: string,
	): Promise<Skill> {
		const current = await this.get(id);
		if (!current) throw new SkillError("no such skill");
		const next = {
			name: (patch.name ?? current.name).trim().slice(0, 80),
			description: oneLine(patch.description ?? current.description),
			content: (patch.content ?? current.content).slice(0, 50_000),
		};
		if (next.name !== current.name || next.description !== current.description || next.content !== current.content)
			await this.#keepRevision(current, by);
		await this.#sql.query(
			"UPDATE skills SET name = $1, description = $2, content = $3, updated_at = $4, owner_only = $6 WHERE id = $5",
			[
				(patch.name ?? current.name).trim().slice(0, 80),
				oneLine(patch.description ?? current.description),
				(patch.content ?? current.content).slice(0, 50_000),
				Date.now(),
				id,
				patch.ownerOnly ?? current.ownerOnly === true,
			],
		);
		return (await this.get(id))!;
	}

	/** Keeps the skill's text as it is now as its next version, dropping versions past the newest kept. */
	async #keepRevision(current: Skill, by: string | undefined, now = Date.now()): Promise<void> {
		const { rows } = await this.#sql.query<{ version: number | null }>(
			"SELECT max(version) AS version FROM skill_revisions WHERE skill_id = $1",
			[current.id],
		);
		const version = (rows[0]?.version ?? 0) + 1;
		await this.#sql.query(
			`INSERT INTO skill_revisions (account_id, skill_id, version, name, description, content, written_at, replaced_at, replaced_by)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
			[
				this.#accountId,
				current.id,
				version,
				current.name,
				current.description,
				current.content,
				current.updatedAt,
				now,
				by ?? null,
			],
		);
		await this.#sql.query("DELETE FROM skill_revisions WHERE skill_id = $1 AND version <= $2", [
			current.id,
			version - SKILL_REVISIONS_KEPT,
		]);
	}

	/** The skill's earlier versions, newest first. */
	async revisions(id: string): Promise<SkillRevision[]> {
		const { rows } = await this.#sql.query<{
			version: number;
			name: string;
			description: string;
			content: string;
			written_at: string;
			replaced_at: string;
			replaced_by: string | null;
		}>(
			"SELECT version, name, description, content, written_at, replaced_at, replaced_by FROM skill_revisions WHERE skill_id = $1 ORDER BY version DESC",
			[id],
		);
		return rows.map((row) => ({
			version: Number(row.version),
			name: row.name,
			description: row.description,
			content: row.content,
			writtenAt: Number(row.written_at),
			replacedAt: Number(row.replaced_at),
			...(row.replaced_by ? { replacedBy: row.replaced_by } : {}),
		}));
	}

	/** Puts version `version` back (by `by`); the text it replaces is kept as a version in turn. */
	async restore(id: string, version: number, by?: string): Promise<Skill> {
		const revision = (await this.revisions(id)).find((entry) => entry.version === version);
		if (!revision) throw new SkillError("no such version of that skill");
		return this.update(id, { name: revision.name, description: revision.description, content: revision.content }, by);
	}

	/** The owner changed a bot's skill (its steps or files): the bot no longer changes it without asking. */
	async markOwnerEdited(id: string): Promise<void> {
		await this.#sql.query("UPDATE skills SET owner_edited = true WHERE id = $1 AND scope = 'bot'", [id]);
	}

	/** Shares a bot's skill with all the user's bots. */
	async share(id: string): Promise<Skill> {
		if (!(await this.get(id))) throw new SkillError("no such skill");
		await this.#sql.query(
			"UPDATE skills SET scope = 'user', bot_id = NULL, updated_at = $1 WHERE id = $2 AND scope = 'bot'",
			[Date.now(), id],
		);
		return (await this.get(id))!;
	}

	async delete(id: string): Promise<void> {
		await this.#sql.query("DELETE FROM skills WHERE id = $1", [id]);
	}

	/** One of a skill's files, or undefined when it has none at `path`. */
	async readFile(id: string, path: string): Promise<Uint8Array | undefined> {
		const clean = refuse(() => skillFilePath(path));
		const { rows } = await this.#sql.query<{ body: string }>(
			"SELECT encode(body, 'base64') AS body FROM skill_files WHERE skill_id = $1 AND path = $2",
			[id, clean],
		);
		return rows[0] ? Uint8Array.from(atob(rows[0].body.replace(/\s+/g, "")), (char) => char.charCodeAt(0)) : undefined;
	}

	/** Adds or replaces files of a skill, as one change: the skill's time moves so a bot's copy is refreshed. */
	async putFiles(id: string, uploads: readonly SkillFileUpload[]): Promise<Skill> {
		if (!(await this.get(id))) throw new SkillError("no such skill");
		for (const file of checkUploads(uploads)) await putFile(this.#sql, this.#accountId, id, file.path, file.body);
		await touch(this.#sql, id);
		return (await this.get(id))!;
	}

	/** Replaces all of a skill's files with `uploads` (a re-import), refused as a whole when one is bad. */
	async replaceFiles(id: string, uploads: readonly SkillFileUpload[]): Promise<Skill> {
		const files = checkUploads(uploads);
		await this.#sql.query("DELETE FROM skill_files WHERE skill_id = $1", [id]);
		for (const file of files) await putFile(this.#sql, this.#accountId, id, file.path, file.body);
		await touch(this.#sql, id);
		return (await this.get(id))!;
	}

	async deleteFile(id: string, path: string): Promise<Skill> {
		if (!(await this.get(id))) throw new SkillError("no such skill");
		await this.#sql.query("DELETE FROM skill_files WHERE skill_id = $1 AND path = $2", [
			id,
			refuse(() => skillFilePath(path)),
		]);
		await touch(this.#sql, id);
		return (await this.get(id))!;
	}
}
