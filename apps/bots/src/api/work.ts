// Routines, runs and usage; pages; the inbox and tasks.
import type { Page } from "@knightcode/bots-protocol";
import type { Principal } from "../auth/session.ts";
import { randomToken } from "../auth/util.ts";
import type { Env } from "../env.ts";
import { accountBotIds } from "./bots.ts";
import { botOf, defined, type Handlers, HttpError, notFound, ownedBot, userOf } from "./http.ts";

/** The bot holding routine `id` (routines live in their bot). */
async function routineBot(env: Env, principal: Principal, id: string): Promise<string> {
	for (const botId of await accountBotIds(env, principal)) if (await botOf(env, botId).hasRoutine(principal, id)) return botId;
	throw notFound(`routine ${id}`);
}

/** Whether a page is shared by link, and its public address. */
async function pageShare(env: Env, accountId: string, pageId: string): Promise<{ access: "private" | "link"; url?: string }> {
	const row = await env.DB.prepare("SELECT token FROM shared_pages WHERE account_id = ? AND page_id = ?").bind(accountId, pageId).first<{ token: string }>();
	return row ? { access: "link", url: `${env.APP_ORIGIN ?? "https://bots.knightcode.dev"}/p/${row.token}` } : { access: "private" };
}

export const workHandlers: Handlers = {
	listRoutines: async (env, principal, { botId }) => {
		const ids = botId ? [await ownedBot(env, principal, botId)] : await accountBotIds(env, principal);
		const routines = [];
		for (const id of ids) routines.push(...(await botOf(env, id).clientRoutines(principal)));
		return { routines };
	},
	getRoutine: async (env, principal, { id }) => {
		const routine = (await botOf(env, await routineBot(env, principal, id)).clientRoutines(principal)).find((candidate) => candidate.id === id);
		if (!routine) throw notFound(`routine ${id}`);
		return routine;
	},
	createRoutine: async (env, principal, { botId, ...fields }) => botOf(env, await ownedBot(env, principal, botId)).createClientRoutine(principal, fields),
	updateRoutine: async (env, principal, { id, ifUpdatedAt, ...patch }) => {
		const saved = await botOf(env, await routineBot(env, principal, id)).updateClientRoutine(principal, id, defined(patch), ifUpdatedAt);
		if ("conflict" in saved) throw new HttpError(409, "conflict", "This routine changed since you opened it (in another tab, or by the bot). Reload it to see the latest, then make your change again.");
		return saved;
	},
	deleteRoutine: async (env, principal, { id }) => {
		await botOf(env, await routineBot(env, principal, id)).deleteRoutine(principal, id);
		return { ok: true };
	},
	testRoutine: async (env, principal, { id }) => botOf(env, await routineBot(env, principal, id)).testRoutine(principal, id),
	mintWebhook: async (env, principal, { id }) => botOf(env, await routineBot(env, principal, id)).mintWebhook(principal, id),
	estimateWatch: async (_env, _principal, { trigger }) => {
		if (trigger.kind !== "watch" || trigger.target === "connector") return { computerHoursPerMonth: 0 };
		// Checks that need the computer run at most hourly while it sleeps; each wakes it for one 5-minute block.
		const checksPerMonth = (30 * 24 * 60) / Math.max(60, trigger.everyMinutes);
		return { computerHoursPerMonth: Math.round(((checksPerMonth * 5) / 60) * 10) / 10 };
	},
	listRuns: async (env, principal, filter) => {
		const ids = filter.botId ? [await ownedBot(env, principal, filter.botId)] : await accountBotIds(env, principal);
		const runs = [];
		for (const id of ids) runs.push(...(await botOf(env, id).clientRuns(principal, filter)));
		return { runs: runs.sort((a, b) => b.startedAt - a.startedAt) };
	},
	stopRun: async (env, principal, { id }) => {
		for (const botId of await accountBotIds(env, principal)) {
			const run = await botOf(env, botId).stopClientRun(principal, id);
			if (run) return run;
		}
		throw notFound(`run ${id}`);
	},
	listUsage: async (env, principal, { from, to }) => ({ rows: await userOf(env, principal).usageRows(from, to) }),

	listPages: async (env, principal, { q }) => ({ pages: await userOf(env, principal).pageList(q ?? "") }),
	getPage: async (env, principal, { id }) => {
		const page = await userOf(env, principal).pageGet(id);
		if (!page) throw notFound(`page ${id}`);
		return page;
	},
	updatePage: async (env, principal, { id, baseVersion, ...patch }) =>
		userOf(env, principal).pageUpdate(id, { kind: "user" }, { ...defined(patch), baseVersion }),
	deletePage: async (env, principal, { id }) => {
		if (!(await userOf(env, principal).pageDelete(id))) throw notFound(`page ${id}`);
		return { ok: true };
	},
	pinPage: async (env, principal, { id, pinned }) => {
		if (!(await userOf(env, principal).pagePin(id, pinned))) throw notFound(`page ${id}`);
		return { ok: true };
	},
	getPageVersion: async (env, principal, { id, version }) => {
		const page = await userOf(env, principal).pageVersion(id, Number(version));
		if (!page) throw notFound(`version ${version} of ${id}`);
		return page;
	},
	restorePageVersion: async (env, principal, { id, version }) => userOf(env, principal).pageRestore(id, Number(version)),
	listPageVersions: async (env, principal, { id }) => ({ versions: await userOf(env, principal).pageVersions(id) }),
	pressPageButton: async (env, principal, { id, blockId, action, label }) => {
		// The page as the contract types it (the RPC stub's mapped type loses the block union).
		const page = (await userOf(env, principal).pageGet(id)) as Page | undefined;
		const block = page?.blocks.find((candidate) => candidate.id === blockId);
		if (page && block?.type === "button") return botOf(env, page.ownerBotId).pressButton(principal, block.action, block.label);
		// A code page's own control: the owner pressed it, so it runs as their run under the same rules as a button.
		if (page && block?.type === "html" && action)
			return botOf(env, page.ownerBotId).pressButton(principal, action, label ?? (action.kind === "routine" ? "Run routine" : action.tool));
		throw notFound(`button ${blockId}`);
	},
	getPageShare: async (env, principal, { id }) => pageShare(env, principal.accountId, id),
	setPageShare: async (env, principal, { id, access }) => {
		if (!(await userOf(env, principal).pageGet(id))) throw notFound(`page ${id}`);
		if (access === "private") await env.DB.prepare("DELETE FROM shared_pages WHERE account_id = ? AND page_id = ?").bind(principal.accountId, id).run();
		else
			await env.DB.prepare("INSERT OR IGNORE INTO shared_pages (token, account_id, page_id, created_at) VALUES (?, ?, ?, ?)")
				.bind(randomToken(18), principal.accountId, id, Date.now())
				.run();
		return pageShare(env, principal.accountId, id);
	},
	exportPage: async (env, principal, { id, format }) => ({ fileId: await userOf(env, principal).pageExport(id, format) }),

	listInbox: async (env, principal) => userOf(env, principal).inboxAll(),
	updateInboxItem: async (env, principal, { id, ...patch }) => {
		const item = await userOf(env, principal).inboxMark(id, defined(patch));
		if (!item) throw notFound(`inbox item ${id}`);
		await userOf(env, principal).broadcast({ kind: "inbox", item });
		return item;
	},
	createTask: async (env, principal, fields) => userOf(env, principal).taskAdd({ ...fields, source: "user" }),
	updateTask: async (env, principal, { id, ...patch }) => userOf(env, principal).taskUpdate(id, defined(patch)),
};
