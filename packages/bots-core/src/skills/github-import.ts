// From GitHub (spec section 18): previews the skills in a repository (every SKILL.md, read over HTTPS through the
// guarded fetch, no git) before the user adds the ones they pick. A repository without skills is refused. A skill's
// other files (references, scripts, assets in its folder) are listed in the preview from the same tree listing and
// fetched only when the user adds it; nothing fetched ever runs here. Copied from the Worker's skills/github-import.ts.
import type { SkillDraft, SkillFile, SkillFileUpload } from "@knightcode/bots-protocol";
import { type FetchPolicy, guardedFetch } from "../connectors/guarded-fetch.ts";
import { SKILL_BYTES_MAX, SKILL_FILE_MAX, SKILL_FILES_MAX, skillFilePath, textOf, toBase64 } from "./files.ts";

const MAX_SKILLS = 50;
const MAX_FILE_BYTES = 100_000;
/** Files one add fetches across all its skills: each costs subrequests, and a Worker has a bounded number. */
const MAX_FETCHED_FILES = 300;
const FETCH_CONCURRENCY = 6;

export class NoSkills extends Error {
	constructor() {
		super("This repository has no skills (no SKILL.md files).");
		this.name = "NoSkills";
	}
}

/** owner, repo, ref and folder from a github.com URL. */
export function parseGitHubUrl(url: string): { owner: string; repo: string; ref?: string; path: string } {
	const parsed = new URL(url);
	if (parsed.hostname !== "github.com") throw new Error("Use a github.com repository link.");
	const [owner, repo, kind, ref, ...rest] = parsed.pathname.replace(/^\/|\/$/g, "").split("/");
	if (!owner || !repo) throw new Error("Use a github.com repository link.");
	return {
		owner,
		repo: repo.replace(/\.git$/, ""),
		...(kind === "tree" && ref ? { ref } : {}),
		path: kind === "tree" ? rest.join("/") : "",
	};
}

/**
 * The top-level `key: value` fields of a frontmatter block, lower-cased keys. A value may go on over indented lines, or
 * be a block scalar: `>` folds its lines into one, `|` keeps them. Quotes around a value are taken off.
 */
export function frontmatterFields(block: string): Record<string, string> {
	const lines = block.split(/\r?\n/);
	const fields: Record<string, string> = {};
	for (let index = 0; index < lines.length; index++) {
		const field = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(lines[index]!);
		if (!field) continue;
		let value = field[2]!.trim();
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
		fields[field[1]!.toLowerCase()] = value.replace(/^(["'])([\s\S]*)\1$/, "$2");
	}
	return fields;
}

/** name and description from a SKILL.md's frontmatter, and its body. */
export function parseSkillFile(text: string, fallbackName: string): SkillDraft {
	const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
	const fields = frontmatterFields(match?.[1] ?? "");
	return {
		name: fields.name || fallbackName,
		description: (fields.description ?? "").replace(/\s+/g, " ").slice(0, 300),
		content: (match ? match[2]! : text).trim(),
		...(ownerOnly(fields) ? { ownerOnly: true } : {}),
	};
}

/** A SKILL.md that only a person starts: `disable-model-invocation: true`. */
export function ownerOnly(fields: Record<string, string>): boolean {
	return /^(true|yes|on|1)$/i.test((fields["disable-model-invocation"] ?? "").trim());
}

type TreeItem = { path: string; type: string; size?: number };

/** Parts of a path that never belong in a skill: hidden files, caches, dependency folders. */
const SKIPPED_PART = /^(\..*|node_modules|__pycache__)$/;

/**
 * The files of the skill whose SKILL.md is in `folder` ("" for the repository's root), relative to that folder: ones
 * inside a deeper skill's folder belong to that skill. Kept within the per-file, count and total limits, in path order.
 */
export function skillFolderFiles(folder: string, tree: readonly TreeItem[]): SkillFile[] {
	const prefix = folder ? `${folder}/` : "";
	const nested = tree
		.filter((item) => item.type === "blob" && /(^|\/)SKILL\.md$/i.test(item.path) && item.path.startsWith(prefix))
		.map((item) => item.path.slice(0, item.path.lastIndexOf("/") + 1))
		.filter((dir) => dir !== prefix);
	const out: SkillFile[] = [];
	let total = 0;
	for (const item of [...tree].sort((a, b) => a.path.localeCompare(b.path))) {
		if (item.type !== "blob" || !item.path.startsWith(prefix)) continue;
		const path = item.path.slice(prefix.length);
		if (path.toLowerCase() === "skill.md" || path.split("/").some((part) => SKIPPED_PART.test(part))) continue;
		if (nested.some((dir) => item.path.startsWith(dir))) continue;
		const size = item.size ?? 0;
		if (size > SKILL_FILE_MAX || total + size > SKILL_BYTES_MAX || out.length >= SKILL_FILES_MAX) continue;
		try {
			out.push({ path: skillFilePath(path), size });
			total += size;
		} catch {
			// A name a skill folder cannot hold is left out.
		}
	}
	return out;
}

type Fetch = (url: string) => Promise<Response>;

/** A preview's draft, with where its folder is in the repository (kept on the server). */
export type GitHubSkill = SkillDraft & { folder: string };

interface Repository {
	owner: string;
	repo: string;
	branch: string;
	/** The folder the link pointed at; "" for the whole repository. */
	path: string;
	tree: TreeItem[];
	get: Fetch;
}

const rawUrl = (source: Repository, path: string) =>
	`https://raw.githubusercontent.com/${source.owner}/${source.repo}/${encodeURIComponent(source.branch)}/${path.split("/").map(encodeURIComponent).join("/")}`;

async function openRepository(
	url: string,
	fetcher?: Fetch,
	policy: FetchPolicy = { allowPrivate: [] },
): Promise<Repository> {
	const get: Fetch =
		fetcher ?? ((target) => guardedFetch(target, { headers: { "user-agent": "knightcode-bots" } }, policy));
	const { owner, repo, ref, path } = parseGitHubUrl(url);
	const branch =
		ref ??
		((await (await get(`https://api.github.com/repos/${owner}/${repo}`)).json()) as { default_branch?: string })
			.default_branch ??
		"main";
	const listing = (await (
		await get(`https://api.github.com/repos/${owner}/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`)
	).json()) as { tree?: TreeItem[] };
	return { owner, repo, branch, path, tree: listing.tree ?? [], get };
}

async function skillsOf(source: Repository): Promise<GitHubSkill[]> {
	const files = source.tree
		.filter(
			(item) =>
				item.type === "blob" &&
				/(^|\/)SKILL\.md$/i.test(item.path) &&
				(!source.path || item.path.startsWith(`${source.path}/`)),
		)
		.filter((item) => (item.size ?? 0) <= MAX_FILE_BYTES)
		.slice(0, MAX_SKILLS);
	if (files.length === 0) throw new NoSkills();
	const drafts: GitHubSkill[] = [];
	for (const file of files) {
		const response = await source.get(rawUrl(source, file.path));
		if (!response.ok) continue;
		const folder = file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/")) : "";
		const draft = parseSkillFile(await response.text(), folder.split("/").pop() || source.repo);
		const extra = skillFolderFiles(folder, source.tree);
		drafts.push({ ...draft, ...(extra.length ? { files: extra } : {}), folder });
	}
	if (drafts.length === 0) throw new NoSkills();
	return drafts;
}

/** The repository's skills, for the preview; throws `NoSkills` when it has none. */
export async function importFromGitHub(url: string, fetcher?: Fetch, policy?: FetchPolicy): Promise<GitHubSkill[]> {
	return skillsOf(await openRepository(url, fetcher, policy));
}

/** The drafts as the browser sees them: without the repository folder. */
export const previewDrafts = (drafts: readonly GitHubSkill[]): SkillDraft[] =>
	drafts.map(({ folder: _folder, ...draft }) => draft);

/** One file's bytes as an upload: text as is, anything else base64. */
export function asUpload(path: string, bytes: Uint8Array): SkillFileUpload {
	const text = textOf(bytes);
	return text === undefined ? { path, content: toBase64(bytes), encoding: "base64" } : { path, content: text };
}

/**
 * The picked skills with their files fetched, ready to add. A file that does not arrive is left out; past the fetch
 * budget the remaining files are not fetched. `missing` counts the files not brought.
 */
export async function fetchGitHubSkills(
	url: string,
	names: readonly string[],
	fetcher?: Fetch,
	policy?: FetchPolicy,
): Promise<{ skills: (SkillDraft & { uploads: SkillFileUpload[] })[]; missing: number }> {
	const source = await openRepository(url, fetcher, policy);
	const drafts = (await skillsOf(source)).filter((draft) => names.includes(draft.name));
	let budget = MAX_FETCHED_FILES;
	let missing = 0;
	const skills: (SkillDraft & { uploads: SkillFileUpload[] })[] = [];
	for (const { folder, files = [], ...draft } of drafts) {
		const wanted = files.slice(0, Math.max(0, budget));
		budget -= wanted.length;
		missing += files.length - wanted.length;
		const uploads: SkillFileUpload[] = [];
		for (let start = 0; start < wanted.length; start += FETCH_CONCURRENCY) {
			const batch = await Promise.all(
				wanted.slice(start, start + FETCH_CONCURRENCY).map(async (file) => {
					const response = await source
						.get(rawUrl(source, folder ? `${folder}/${file.path}` : file.path))
						.catch(() => undefined);
					if (!response?.ok) return undefined;
					const bytes = new Uint8Array(await response.arrayBuffer());
					return bytes.byteLength > SKILL_FILE_MAX ? undefined : asUpload(file.path, bytes);
				}),
			);
			for (const upload of batch) if (upload) uploads.push(upload);
			missing += batch.filter((upload) => !upload).length;
		}
		skills.push({ ...draft, uploads });
	}
	return { skills, missing };
}
