// The skills routes (spec section 18): the account's skills library and each skill's files, and skills added from a
// GitHub repository. Copied from the Worker's api/workspace.ts (listSkills to addGitHubSkills) and the user object's
// skill methods; their edges changed to bots-core's skills library in the account's scope. A refusal the owner can act
// on (a bad file, too many files) answers 400 with its sentence.
import type { Principal } from "@knightcode/bots-core/auth";
import { BotError, ownedBot } from "@knightcode/bots-core/bots";
import { fetchGitHubSkills, importFromGitHub, NoSkills, previewDrafts, SkillError, SkillLibrary, textOf, toBase64 } from "@knightcode/bots-core/skills";
import type { Sql } from "@knightcode/bots-ports";
import type { Handlers, RouteDependencies } from "./routes.ts";
import { HttpError } from "./routes.ts";

const notFound = (what: string) => new HttpError(404, "not_found", `no ${what}`);

/** `work` with the account's library, its refusals as HTTP answers. */
const inLibrary = <T>(deps: RouteDependencies, principal: Principal, work: (skills: SkillLibrary, sql: Sql) => Promise<T>): Promise<T> =>
	deps.database.account(principal.accountId, async (sql) => {
		try {
			return await work(new SkillLibrary(sql, principal.accountId), sql);
		} catch (error) {
			if (error instanceof SkillError) throw error.message === "no such skill" ? notFound("such skill") : new HttpError(400, "refused", error.message);
			if (error instanceof BotError) throw new HttpError(error.status, error.code, error.message);
			throw error;
		}
	});

export const SKILL_HANDLERS: Handlers = {
	listSkills: async (deps, principal, filter) => ({
		skills: await inLibrary(deps, principal, (skills) =>
			skills.list({
				...(filter.scope !== undefined ? { scope: filter.scope } : {}),
				...(filter.botId !== undefined ? { botId: filter.botId } : {}),
				...(filter.q !== undefined ? { q: filter.q } : {}),
			}),
		),
	}),
	createSkill: async (deps, principal, { botId, ...fields }) =>
		inLibrary(deps, principal, async (skills, sql) => {
			if (botId) await ownedBot(sql, botId);
			return skills.add({ ...fields, scope: botId ? "bot" : "user", ...(botId ? { botId } : {}) });
		}),
	updateSkill: async (deps, principal, { id, ...patch }) =>
		inLibrary(deps, principal, (skills) =>
			skills.update(id, {
				...(patch.name !== undefined ? { name: patch.name } : {}),
				...(patch.description !== undefined ? { description: patch.description } : {}),
				...(patch.content !== undefined ? { content: patch.content } : {}),
			}),
		),
	deleteSkill: async (deps, principal, { id }) => {
		await inLibrary(deps, principal, (skills) => skills.delete(id));
		return { ok: true };
	},
	shareSkill: async (deps, principal, { id }) => inLibrary(deps, principal, (skills) => skills.share(id)),
	readSkillFile: async (deps, principal, { id, path }) => {
		const body = await inLibrary(deps, principal, (skills) => skills.readFile(id, path));
		if (!body) throw notFound("such file in that skill");
		const text = textOf(body);
		return { path, size: body.byteLength, ...(text === undefined ? { base64: toBase64(body) } : { text }) };
	},
	putSkillFile: async (deps, principal, { id, file }) => inLibrary(deps, principal, (skills) => skills.putFiles(id, [file])),
	deleteSkillFile: async (deps, principal, { id, path }) => inLibrary(deps, principal, (skills) => skills.deleteFile(id, path)),
	previewGitHubSkills: async (_deps, _principal, { url }) => {
		try {
			return { skills: previewDrafts(await importFromGitHub(url)) };
		} catch (error) {
			if (error instanceof NoSkills) throw new HttpError(404, "no_skills", "that repository has no skills");
			throw new HttpError(400, "not_github", "paste a GitHub repository URL");
		}
	},
	addGitHubSkills: async (deps, principal, { url, names }) => {
		const found = await fetchGitHubSkills(url, names);
		// The skills and their files are added together or not at all.
		const skills = await inLibrary(deps, principal, async (library) => {
			const added = [];
			for (const { uploads, ...draft } of found.skills) added.push(await library.add({ ...draft, files: uploads, scope: "user" }));
			return added;
		});
		return { skills, ...(found.missing ? { missing: found.missing } : {}) };
	},
};
