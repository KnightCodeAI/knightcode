// The skills routes (spec section 18): the account's skills library and each skill's files, and skills added from a
// GitHub repository, and teaching a bot a skill by showing it. Copied from the Worker's api/workspace.ts (listSkills to
// addGitHubSkills, the teaching routes) and the user object's
// skill methods; their edges changed to bots-core's skills library in the account's scope. A refusal the owner can act
// on (a bad file, too many files) answers 400 with its sentence.
import type { Principal } from "@knightcode/bots-core/auth";
import { BotError, ownedBot } from "@knightcode/bots-core/bots";
import { fetchGitHubSkills, importFromGitHub, NoSkills, previewDrafts, SkillError, SkillLibrary, Teaching, textOf, toBase64 } from "@knightcode/bots-core/skills";
import { stopTeaching } from "@knightcode/bots-adapters";
import type { Sql } from "@knightcode/bots-ports";
import type { Handlers, RouteDependencies } from "./routes.ts";
import { HttpError } from "./routes.ts";

const notFound = (what: string) => new HttpError(404, "not_found", `no ${what}`);

/** A refusal as its HTTP answer: what is missing 404, what the owner can fix 400. */
function asHttp(error: unknown): unknown {
	if (error instanceof SkillError) return error.message.startsWith("no such") ? notFound(error.message.slice(3)) : new HttpError(400, "refused", error.message);
	if (error instanceof BotError) return new HttpError(error.status, error.code, error.message);
	return error;
}

/** `work` with the account's library, its refusals as HTTP answers. */
const inLibrary = <T>(deps: RouteDependencies, principal: Principal, work: (skills: SkillLibrary, sql: Sql) => Promise<T>): Promise<T> =>
	deps.database.account(principal.accountId, async (sql) => {
		try {
			return await work(new SkillLibrary(sql, principal.accountId), sql);
		} catch (error) {
			throw asHttp(error);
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
	// The owner's edit of a bot's skill stands: the bot no longer changes it without asking.
	updateSkill: async (deps, principal, { id, ...patch }) =>
		inLibrary(deps, principal, async (skills) => {
			await skills.update(id, {
				...(patch.name !== undefined ? { name: patch.name } : {}),
				...(patch.description !== undefined ? { description: patch.description } : {}),
				...(patch.content !== undefined ? { content: patch.content } : {}),
				...(patch.ownerOnly !== undefined ? { ownerOnly: patch.ownerOnly } : {}),
			}, "owner");
			await skills.markOwnerEdited(id);
			return (await skills.get(id))!;
		}),
	listSkillRevisions: async (deps, principal, { id }) =>
		inLibrary(deps, principal, async (skills) => {
			if (!(await skills.get(id))) throw new SkillError("no such skill");
			return { revisions: await skills.revisions(id) };
		}),
	// Putting a version back is the owner's edit, as an edit in the editor is.
	restoreSkillRevision: async (deps, principal, { id, version }) =>
		inLibrary(deps, principal, async (skills) => {
			const restored = await skills.restore(id, Number(version), "owner");
			await skills.markOwnerEdited(id);
			return restored;
		}),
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
	putSkillFile: async (deps, principal, { id, file }) =>
		inLibrary(deps, principal, async (skills) => {
			await skills.putFiles(id, [file]);
			await skills.markOwnerEdited(id);
			return (await skills.get(id))!;
		}),
	deleteSkillFile: async (deps, principal, { id, path }) =>
		inLibrary(deps, principal, async (skills) => {
			await skills.deleteFile(id, path);
			await skills.markOwnerEdited(id);
			return (await skills.get(id))!;
		}),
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
	startTeaching: async (deps, principal, { botId, goal }) =>
		inLibrary(deps, principal, async (_skills, sql) => {
			await ownedBot(sql, botId);
			return new Teaching(sql, principal.accountId, botId).start(goal);
		}),
	stopTeaching: async (deps, principal, { botId, sessionId }) => {
		await inLibrary(deps, principal, (_skills, sql) => ownedBot(sql, botId));
		return stopTeaching(deps, principal.accountId, botId, sessionId).catch((error: unknown) => {
			throw asHttp(error);
		});
	},
	/** Stops recording and deletes it, drafting nothing. */
	discardTeaching: async (deps, principal, { botId, sessionId }) => {
		await inLibrary(deps, principal, async (_skills, sql) => {
			await ownedBot(sql, botId);
			await new Teaching(sql, principal.accountId, botId).discard(sessionId);
		});
		return { ok: true };
	},
};
