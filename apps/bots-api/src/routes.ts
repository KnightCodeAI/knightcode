// The routes served so far (node-runtime.md sections 9.6 and 11), each a call into bots-core in the account's
// row-level-security scope. Copied from the Worker's api/account.ts, api/bots.ts, api/threads.ts and api/work.ts, the
// handlers of the topics that have landed; every other route answers 501 until its topic lands. A change to a bot is
// also sent to the account's open apps as an event, as the Worker's `changed` did.
import type { Bot, RouteName, RouteRequest, RouteResponse } from "@knightcode/bots-protocol";
import { onboarding, readAccount, touch, updateAccount, AccountState } from "@knightcode/bots-core/account";
import { claimHandle, issueTicket, type Principal } from "@knightcode/bots-core/auth";
import {
	BotError,
	botEntity,
	createBot,
	listBots,
	listModels,
	listProviders,
	type ModelsConfig,
	ownedBot,
	setBotFlags,
	updateBot,
} from "@knightcode/bots-core/bots";
import { historyPage, viewOfFrames } from "@knightcode/bots-core/threads";
import { deleteFile, fileRef, type FileStore, fileUrl, listFiles, pinFile, putFile } from "@knightcode/bots-core/files";
import { appendAccountEvent, framesSince } from "@knightcode/bots-db";
import type { Database, Sql } from "@knightcode/bots-ports";
import { TEMPLATES } from "@knightcode/bots-ui/templates";
import type pg from "pg";

/** What the handlers run on. */
export interface RouteDependencies {
	pool: pg.Pool;
	database: Database;
	sessionSecret: string;
	models: ModelsConfig;
	/** File bodies and the key that seals them. */
	files: FileStore;
	/** The bot's model or thinking changed: the run that holds the bot uses it from its next request. */
	modelChanged(principal: Principal, botId: string, model: Bot["model"]): Promise<void>;
}

export type Handler<N extends RouteName> = (deps: RouteDependencies, principal: Principal, request: RouteRequest<N>) => Promise<RouteResponse<N>>;
export type Handlers = { [N in RouteName]?: Handler<N> };

/** An answer with a status and code the client acts on. */
export class HttpError extends Error {
	readonly status: number;
	readonly code: string;

	constructor(status: number, code: string, message?: string) {
		super(message ?? code);
		this.status = status;
		this.code = code;
	}
}

const notFound = (what: string) => new HttpError(404, "not_found", `no ${what}`);

/** The request's fields without the undefined ones, so a spread never clears a field by accident. */
function defined<T extends object>(value: T): Partial<T> {
	return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as Partial<T>;
}

/** Runs `work` in the principal's account scope. */
const inAccount = <T>(deps: RouteDependencies, principal: Principal, work: (sql: Sql) => Promise<T>): Promise<T> =>
	deps.database.account(principal.accountId, work);

/** The bot as it is now, also sent to the account's open apps. */
async function changed(deps: RouteDependencies, principal: Principal, bot: Bot): Promise<Bot> {
	await appendAccountEvent(deps.pool, principal.accountId, { kind: "bot", bot });
	return bot;
}

/** Runs a bots-core call, turning its refusals into HTTP answers. */
async function botCall<T>(work: () => Promise<T>): Promise<T> {
	try {
		return await work();
	} catch (error) {
		if (error instanceof BotError) throw new HttpError(error.status, error.code, error.message);
		throw error;
	}
}

const TICKET_TTL_MS = 60_000;

export const HANDLERS: Handlers = {
	getAccount: async (deps, principal) => inAccount(deps, principal, (sql) => readAccount(sql, principal.accountId)),
	updateAccount: async (deps, principal, patch) => inAccount(deps, principal, (sql) => updateAccount(sql, principal.accountId, defined(patch))),
	claimHandle: async (deps, principal, { handle }) => ({ result: await claimHandle(deps.database, principal.accountId, handle) }) as RouteResponse<"claimHandle">,
	listSignInMethods: async (deps, principal) => {
		const { rows } = await inAccount(deps, principal, (sql) =>
			sql.query<{ provider: string; email: string | null }>("SELECT provider, email FROM identities WHERE account_id = $1", [principal.accountId]),
		);
		const label = { github: "GitHub", google: "Google", email: "Email code" } as Record<string, string>;
		return {
			methods: rows
				.filter((row) => row.provider in label)
				.map((row) => ({ kind: row.provider as "github" | "google" | "email", label: row.email ? `${label[row.provider]} (${row.email})` : label[row.provider]! })),
			// Passkeys arrive with their topic in phase 3b.
			passkeys: [],
		};
	},
	issueTicket: async (deps, principal, { scope }) => ({
		ticket: await issueTicket(deps.sessionSecret, principal, scope, TICKET_TTL_MS),
		expiresAt: Date.now() + TICKET_TTL_MS,
	}),
	getOnboarding: async (deps, principal) => inAccount(deps, principal, (sql) => onboarding(sql, principal.accountId)),
	getCatchUp: async (deps, principal) => {
		// The inbox arrives in phase 3b: until then there is never anything to catch up on, but the visit still counts.
		await inAccount(deps, principal, (sql) => touch(sql, principal.accountId));
		return { catchUp: null };
	},
	listProviders: async (deps) => ({ providers: listProviders(deps.models) }),
	listModels: async (deps) => ({ models: await listModels(deps.models) }),

	listBots: async (deps, principal, { archived }) => ({
		...(await inAccount(deps, principal, (sql) => listBots(sql, principal.accountId, archived ?? false))),
		// Groups arrive with their topic in phase 3b.
		groups: [],
	}),
	createBot: async (deps, principal, { templateId, ...fields }) => {
		const template = templateId ? TEMPLATES.find((candidate) => candidate.id === templateId) : undefined;
		if (templateId && !template) throw notFound(`template ${templateId}`);
		const bot = await botCall(() =>
			inAccount(deps, principal, (sql) =>
				createBot(sql, principal.accountId, {
					...(template ? { purpose: template.description, instructions: template.instructions, avatar: template.avatar, appIds: template.connectors } : {}),
					...defined(fields),
					name: fields.name,
				}),
			),
		);
		return changed(deps, principal, bot);
	},
	getBot: async (deps, principal, { botId }) =>
		botCall(() => inAccount(deps, principal, async (sql) => botEntity(sql, principal.accountId, await ownedBot(sql, botId)))),
	updateBot: async (deps, principal, { botId, ...patch }) => {
		const bot = await botCall(() => inAccount(deps, principal, (sql) => updateBot(sql, principal.accountId, botId, defined(patch) as Partial<Bot>)));
		if (patch.model !== undefined) await deps.modelChanged(principal, botId, bot.model);
		return changed(deps, principal, bot);
	},
	archiveBot: async (deps, principal, { botId }) =>
		changed(deps, principal, await botCall(() => inAccount(deps, principal, (sql) => setBotFlags(sql, principal.accountId, botId, { archived: true, pinned: false })))),
	restoreBot: async (deps, principal, { botId }) =>
		changed(deps, principal, await botCall(() => inAccount(deps, principal, (sql) => setBotFlags(sql, principal.accountId, botId, { archived: false })))),
	markUnread: async (deps, principal, { botId, unread }) => {
		const bot = await botCall(() =>
			inAccount(deps, principal, async (sql) => {
				const current = await botEntity(sql, principal.accountId, await ownedBot(sql, botId));
				return setBotFlags(sql, principal.accountId, botId, { unread: unread ? Math.max(1, current.unread) : 0 });
			}),
		);
		return changed(deps, principal, bot);
	},
	setSections: async (deps, principal, { sections }) => ({
		sections: await inAccount(deps, principal, (sql) => new AccountState(sql, principal.accountId).setSections(sections)),
	}),
	listTemplates: async () => ({ templates: TEMPLATES }),

	getHistory: async (deps, principal, { botId, before, limit }) => {
		await botCall(() => inAccount(deps, principal, (sql) => ownedBot(sql, botId)));
		return historyPage(viewOfFrames(await framesSince(deps.pool, principal.accountId, botId, undefined)), before, limit);
	},
	// Routine and coding runs arrive with their topics in phase 3b: a chat's run is stopped from its thread.
	listRuns: async (deps, principal, { botId }) => {
		if (botId) await botCall(() => inAccount(deps, principal, (sql) => ownedBot(sql, botId)));
		return { runs: [] };
	},
	stopRun: async (_deps, _principal, { id }) => {
		throw notFound(`run ${id}`);
	},

	uploadFile: async (deps, principal, { data, ...meta }) => {
		const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
		if (meta.botId) await botCall(() => inAccount(deps, principal, (sql) => ownedBot(sql, meta.botId!)));
		return putFile(deps.files, principal.accountId, { name: meta.name, kind: meta.kind ?? "attachment", ...(meta.botId ? { botId: meta.botId } : {}), mime: meta.mime }, bytes);
	},
	listFiles: async (deps, principal, filter) => ({ files: await inAccount(deps, principal, (sql) => listFiles(sql, defined(filter))) }),
	getFile: async (deps, principal, { id }) => {
		const ref = await inAccount(deps, principal, (sql) => fileRef(sql, id));
		if (!ref) throw notFound(`file ${id}`);
		return { file: ref, url: fileUrl(id) };
	},
	deleteFile: async (deps, principal, { id }) => {
		await deleteFile(deps.files, principal.accountId, id);
		return { ok: true };
	},
	pinFile: async (deps, principal, { id, pinned }) => {
		const file = await inAccount(deps, principal, (sql) => pinFile(sql, id, pinned));
		if (!file) throw notFound(`file ${id}`);
		return file;
	},
};
