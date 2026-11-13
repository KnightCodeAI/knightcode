// The computer, connectors and skills.
import { textOf, toBase64 } from "../skills/files.ts";
import { fetchGitHubSkills, importFromGitHub, NoSkills, previewDrafts } from "../skills/github-import.ts";
import { botOf, type Handlers, HttpError, notFound, ownedBot, userOf } from "./http.ts";

type ApiEnv = Parameters<typeof userOf>[0];
type ApiPrincipal = Parameters<typeof userOf>[1];

/** The account's shared computer. */
const computerOf = (env: ApiEnv, accountId: string) => env.COMPUTER.get(env.COMPUTER.idFromName(accountId));

/** The computer `botId` runs on: its own when the owner gave it one, else the shared one. Checks the bot is theirs. */
async function computerFor(env: ApiEnv, principal: ApiPrincipal, botId: string | undefined) {
	if (!botId) return { computer: computerOf(env, principal.accountId), privateBot: undefined as string | undefined };
	const owned = await ownedBot(env, principal, botId);
	const name = await botOf(env, owned).computerObjectName();
	return { computer: env.COMPUTER.get(env.COMPUTER.idFromName(name)), privateBot: name === principal.accountId ? undefined : owned };
}

/** A skill or file the library refuses (a bad path, too large, too many) says why, as a 400. */
const refused = <T>(work: Promise<T>): Promise<T> =>
	work.catch((error: unknown) => {
		if (error instanceof HttpError) throw error;
		const message = error instanceof Error ? error.message : String(error);
		throw message === "no such skill" ? notFound("such skill") : new HttpError(400, "skill", message.slice(0, 300));
	});

/** A connector failure the person can act on (a refused token, an address that does not answer) keeps its message. */
const said = <T>(work: Promise<T>): Promise<T> =>
	work.catch((error: unknown) => {
		throw new HttpError(400, "connector", (error instanceof Error ? error.message : String(error)).slice(0, 300));
	});

export const workspaceHandlers: Handlers = {
	getComputer: async (env, principal, { botId }) => (await computerFor(env, principal, botId)).computer.clientState(),
	getScreen: async (env, principal, { botId, mode }) => (await computerFor(env, principal, botId)).computer.screenUrl(principal, botId, mode),
	setControl: async (env, principal, { botId, take }) => {
		const { computer, privateBot } = await computerFor(env, principal, botId);
		const state = await computer.setControl(botId, take);
		await userOf(env, principal).broadcast({ kind: "computer", state, ...(privateBot ? { botId: privateBot } : {}) });
		return state;
	},
	runMaintenance: async (env, principal, { action, botId }) => {
		const { computer, privateBot } = await computerFor(env, principal, botId);
		const state = await computer.startMaintenance(action);
		await userOf(env, principal).broadcast({ kind: "computer", state, ...(privateBot ? { botId: privateBot } : {}) });
		return state;
	},
	getSetupScript: async (env, principal, { botId }) => ({ script: await (await computerFor(env, principal, botId)).computer.setupScript() }),
	putSetupScript: async (env, principal, { script, botId }) => {
		await (await computerFor(env, principal, botId)).computer.setSetupScript(principal, script);
		return { script };
	},
	protectedInput: async (env, principal, { botId, value }) => {
		await (await computerFor(env, principal, botId)).computer.protectedInput(botId, value);
		return { ok: true };
	},
	startTeaching: async (env, principal, { botId, goal }) => botOf(env, await ownedBot(env, principal, botId)).startTeachingFromClient(principal, goal),
	stopTeaching: async (env, principal, { botId, sessionId }) => botOf(env, await ownedBot(env, principal, botId)).stopTeachingFromClient(principal, sessionId),
	discardTeaching: async (env, principal, { botId, sessionId }) => {
		await botOf(env, await ownedBot(env, principal, botId)).discardTeachingFromClient(principal, sessionId);
		return { ok: true };
	},

	listCatalog: async (env, principal, filter) => ({ entries: await userOf(env, principal).catalog(filter) }),
	getCatalogEntry: async (env, principal, { appId }) => {
		const entry = (await userOf(env, principal).catalog({})).find((candidate) => candidate.id === appId);
		if (!entry) throw notFound(`app ${appId}`);
		return entry;
	},
	listAppEvents: async (env, principal, { appId }) => ({ events: await userOf(env, principal).appEvents(appId) }),
	connectApp: async (env, principal, { appId, skills, apiKey }) => said(userOf(env, principal).connectApp(appId, { skills, ...(apiKey ? { apiKey } : {}) })),
	disconnectApp: async (env, principal, { appId }) => {
		await userOf(env, principal).disconnectApp(appId);
		return { ok: true };
	},
	updateConnection: async (env, principal, { appId, ...patch }) => userOf(env, principal).updateConnection(appId, patch),
	addCustomServer: async (env, principal, { name, url, auth }) => said(userOf(env, principal).addCustomServer(name, url, auth)),
	testServer: async (env, principal, { url, auth }) => userOf(env, principal).testServer(url, auth ?? { kind: "none" }),
	checkConnection: async (env, principal, { appId }) => said(userOf(env, principal).checkConnection(appId)),
	removeCustomServer: async (env, principal, { appId }) => {
		await said(userOf(env, principal).removeCustomServer(appId));
		return { ok: true };
	},

	listSkills: async (env, principal, filter) => ({ skills: await userOf(env, principal).skillList(filter) }),
	// Names and what each is for; a preset's instructions are for the helper, not the list.
	listHelperPresets: async (env, principal) => ({
		presets: (await userOf(env, principal).helperPresets()).map(({ name, description, appId }) => ({ name, description, appId })),
	}),
	createSkill: async (env, principal, { botId, ...fields }) => {
		if (botId) await ownedBot(env, principal, botId);
		return refused(userOf(env, principal).skillAdd({ ...fields, scope: botId ? "bot" : "user", ...(botId ? { botId } : {}) }));
	},
	updateSkill: async (env, principal, { id, ...patch }) => userOf(env, principal).skillUpdate(id, patch),
	deleteSkill: async (env, principal, { id }) => {
		await userOf(env, principal).skillDelete(id);
		return { ok: true };
	},
	shareSkill: async (env, principal, { id }) => userOf(env, principal).skillShare(id),
	readSkillFile: async (env, principal, { id, path }) => {
		const body = await refused(userOf(env, principal).skillFile(id, path));
		if (!body) throw notFound("such file in that skill");
		const text = textOf(body);
		return { path, size: body.byteLength, ...(text === undefined ? { base64: toBase64(body) } : { text }) };
	},
	putSkillFile: async (env, principal, { id, file }) => refused(userOf(env, principal).skillPutFiles(id, [file])),
	deleteSkillFile: async (env, principal, { id, path }) => refused(userOf(env, principal).skillDeleteFile(id, path)),
	previewGitHubSkills: async (_env, _principal, { url }) => {
		try {
			return { skills: previewDrafts(await importFromGitHub(url)) };
		} catch (error) {
			if (error instanceof NoSkills) throw new HttpError(404, "no_skills", "that repository has no skills");
			throw new HttpError(400, "not_github", "paste a GitHub repository URL");
		}
	},
	addGitHubSkills: async (env, principal, { url, names }) => {
		const found = await fetchGitHubSkills(url, names);
		const skills = [];
		for (const { uploads, ...draft } of found.skills) skills.push(await refused(userOf(env, principal).skillAdd({ ...draft, files: uploads, scope: "user" })));
		return { skills, ...(found.missing ? { missing: found.missing } : {}) };
	},
};
