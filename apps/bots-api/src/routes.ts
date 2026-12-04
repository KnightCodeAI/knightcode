// The routes served so far (node-runtime.md sections 9.6 and 11), each a call into bots-core in the account's
// row-level-security scope. Copied from the Worker's api/account.ts, api/bots.ts, api/threads.ts and api/work.ts, the
// handlers of the topics that have landed; every other route answers 501 until its topic lands. A change to a bot is
// also sent to the account's open apps as an event, as the Worker's `changed` did.
import type { Bot, RouteName, RouteRequest, RouteResponse, SignInState } from "@knightcode/bots-protocol";
import { onboarding, readAccount, updateAccount, AccountState, listSecurityEvents, recordSecurityEvent } from "@knightcode/bots-core/account";
import { type BotInboxConfig, resolveInboxItem, setPaused, wakeBot, wakeRun } from "@knightcode/bots-adapters";
import { claimHandle, issueTicket, listDevices, type Principal, signOutDevices } from "@knightcode/bots-core/auth";
import { ApiKeyError, createApiKey, listApiKeys, listApiTasks, revokeApiKey } from "@knightcode/bots-core/api";
import {
	BotError,
	botEntity,
	createBot,
	instructionVersions,
	listBots,
	managedBotIds,
	setManagedBots,
	SettingsStore,
	listModels,
	listProviders,
	type ModelsConfig,
	nameTaken,
	ownedBot,
	setBotFlags,
	updateBot,
} from "@knightcode/bots-core/bots";
import {
	type AccountCredentials,
	beginEnrollment,
	checkedFields,
	completeEnrollment,
	connectApiKey,
	disconnectProvider,
	fillDefaultModel,
	hasWebSignIn,
	type ProviderAccess,
	ProviderError,
	vaultDelete,
	VaultInputError,
	vaultList,
	vaultPut,
} from "@knightcode/bots-core/vault";
import { listGroups } from "@knightcode/bots-core/groups";
import { claimNameAddress } from "@knightcode/bots-core/mail";
import { RoutineStore } from "@knightcode/bots-core/routines";
import { addHostEntry, COMPUTER_DENIED_NOTE, historyPage, viewOfFrames } from "@knightcode/bots-core/threads";
import { answerClientApproval, approvalSettings, botApprovals, clientApproval, type GateContext, getApproval, replayRule, updateApprovalSettings } from "@knightcode/bots-core/approvals";
import { deleteFile, fileRef, type FileStore, fileUrl, listFiles, pinFile, putFile } from "@knightcode/bots-core/files";
import { appendAccountEvent, framesSince } from "@knightcode/bots-db";
import type { Database, Sql } from "@knightcode/bots-ports";
import { TEMPLATES } from "@knightcode/bots-ui/templates";
import type pg from "pg";
import { CHANNEL_HANDLERS, type ChannelRoutes } from "./channel-routes.ts";
import { GROUP_HANDLERS } from "./group-routes.ts";
import { INBOX_HANDLERS } from "./inbox-routes.ts";
import { BILLING_HANDLERS, type BillingRoutes } from "./billing-routes.ts";
import { CODING_HANDLERS, type CodingRoutes } from "./coding-routes.ts";
import { COMPUTER_HANDLERS, type ComputerRoutes } from "./computer-routes.ts";
import { MEMORY_HANDLERS } from "./memory-routes.ts";
import { NUDGE_HANDLERS } from "./nudge-routes.ts";
import { PAGE_HANDLERS } from "./page-routes.ts";
import { SKILL_HANDLERS } from "./skill-routes.ts";
import { ROUTINE_HANDLERS, type RoutineRoutes } from "./routine-routes.ts";
import { CONNECTOR_HANDLERS, type ConnectorRoutes } from "./connector-routes.ts";
import { RECIPE_HANDLERS } from "./recipe-routes.ts";
import { BOARD_HANDLERS } from "./board-routes.ts";
import { accountModelsWithLocal, type BotNudgesConfig, type DesktopRelay, type LocalModelsConfig, preparationChanged } from "@knightcode/bots-adapters";
import { ACCOUNT_HANDLERS } from "./account-routes.ts";
import { THREAD_HANDLERS } from "./thread-routes.ts";
import type { BrowserResult } from "@knightcode/bots-core/computers";
import { SETTINGS_HANDLERS } from "./settings-routes.ts";

/** The local model servers' config for the principal's account: the relay, when this server has one. */
export const localModelsConfig = (deps: RouteDependencies): LocalModelsConfig => ({
	pool: deps.pool,
	database: deps.database,
	kek: deps.kek,
	models: deps.models,
	...(deps.desktop ? { relay: deps.desktop } : {}),
});

/**
 * A bot's model is one a catalog has: built in, the account's own servers, or its local ones. Saved, an id no catalog
 * knows fails only later, in a run or the memory work after it.
 */
async function refuseUnknownModel(deps: RouteDependencies, principal: Principal, model: Bot["model"] | undefined): Promise<void> {
	if (!model) return;
	const models = await accountModelsWithLocal(localModelsConfig(deps), principal.accountId);
	if (models.getModel(model.provider, model.modelId)) return;
	if ((await models.getAvailable()).some((item) => item.provider === model.provider && item.id === model.modelId)) return;
	throw new HttpError(400, "invalid", "Unknown model for that provider.");
}

/** What the handlers run on. */
export interface RouteDependencies {
	pool: pg.Pool;
	database: Database;
	sessionSecret: string;
	/** The site's own origin (APP_ORIGIN): passkeys are bound to its host. */
	appOrigin: string;
	models: ModelsConfig;
	/** File bodies and the key that seals them. */
	files: FileStore;
	/** The bot's model or thinking changed: the run that holds the bot uses it from its next request. */
	modelChanged(principal: Principal, botId: string, model: Bot["model"]): Promise<void>;
	/** The account's provider credentials. */
	credentials(accountId: string): AccountCredentials;
	/** The key-encryption key: vault values are sealed under the account's data key, which it wraps. */
	kek: CryptoKey;
	/** Development servers only: local origins a vault credential may name over plain HTTP. */
	devVaultOrigins: readonly string[];
	/** The approval gate of one of the account's bots, for answering its approvals from any process. */
	gateContext(principal: Principal, botId: string): GateContext;
	/** A bot's cards changed: the process holding it shows the change, and a bot open nowhere is opened to show it. */
	cardsChanged(accountId: string, botId: string): Promise<void>;
	/** The inbox's edges: the needs-you events, the owner's pushes and their flush job. */
	inbox: BotInboxConfig;
	/** Hands a bot a note for the model only (a card's answer); it starts the bot again, or waits behind its run. */
	tellBot(accountId: string, botId: string, note: string, requestId: string): Promise<void>;
	/** Ends a bot's tab video and posts it in its chat (the owner's Stop). */
	finishRecording(accountId: string, botId: string): Promise<void>;
	/** The element on the bot's page at a spot the owner pointed at on its screen. */
	pointAt(accountId: string, botId: string, x: number, y: number): Promise<BrowserResult>;
	/** The connectors' routes: the account's connectors, the signal that a bot's apps changed, the panels' origin. */
	connectorRoutes: ConnectorRoutes;
	/** The channels' routes: the mail domain, Slack's install. */
	channelRoutes: ChannelRoutes;
	/** The routines' routes: firing them, and the site's origin for webhook URLs. */
	routineRoutes: RoutineRoutes;
	/** The billing, payments and finance routes: Stripe, bank data, the site's origin. */
	billingRoutes: BillingRoutes;
	/** The coding runs' routes: the runs' config, with the GitHub App when this server has one. */
	codingRoutes: CodingRoutes;
	/** The computer's routes: the computers. */
	computerRoutes: ComputerRoutes;
	/** The owner's desktop app, through the relay: local models and the desktop's view of home routing. */
	desktop?: DesktopRelay;
	/** Automatic preparation: the bots' prepared work and their nudges heartbeat. */
	nudges: BotNudgesConfig;
	/** The bot's tools for its settings screen, each on or off. */
	toolChoices(accountId: string, botId: string): Promise<{ name: string; description: string; enabled: boolean }[]>;
	/** Website sign-ins: the login runs where the page's begin landed; any replica reads and answers it. */
	signIns: {
		begin(principal: Principal, provider: string): Promise<SignInState>;
		read(principal: Principal, provider: string): Promise<SignInState>;
		answer(principal: Principal, provider: string, value: string): Promise<SignInState>;
		cancel(principal: Principal, provider: string): Promise<void>;
	};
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

/** Runs a provider call, turning its refusals (a missing or malformed setting) into HTTP answers. */
async function providerCall<T>(work: () => Promise<T>): Promise<T> {
	try {
		return await work();
	} catch (error) {
		if (error instanceof ProviderError) throw new HttpError(error.status, error.code, error.message);
		throw error;
	}
}

/** What connecting a provider runs on, for the principal's account. */
const providerAccess = (deps: RouteDependencies, principal: Principal): ProviderAccess => ({
	database: deps.database,
	models: deps.models,
	credentials: deps.credentials(principal.accountId),
	accountId: principal.accountId,
});

const TICKET_TTL_MS = 60_000;

/** Creates a bot (from a template or not), with its address and the template's routines; the bot as the client sees it. */
export async function newBot(deps: RouteDependencies, principal: Principal, { templateId, ...fields }: RouteRequest<"createBot">): Promise<Bot> {
	const template = templateId ? TEMPLATES.find((candidate) => candidate.id === templateId) : undefined;
	if (templateId && !template) throw notFound(`template ${templateId}`);
	if (await inAccount(deps, principal, (sql) => nameTaken(sql, fields.name)))
		throw new HttpError(409, "name_taken", `You already have a bot called ${fields.name.trim()}. Give this one another name.`);
	await refuseUnknownModel(deps, principal, fields.model);
	// Without an account default, the first connected provider with a listed default model gives one.
	const model = fields.model ?? (await fillDefaultModel(providerAccess(deps, principal)));
	const bot = await botCall(() =>
		inAccount(deps, principal, async (sql) => {
			const created = await createBot(sql, principal.accountId, {
				...(template
					? {
							purpose: template.description,
							instructions: template.instructions,
							avatar: template.avatar,
							appIds: template.connectors,
							...(template.starters?.length ? { starters: template.starters } : {}),
						}
					: {}),
				...defined(fields),
				...(model ? { model } : {}),
				name: fields.name,
			});
			// Its address from its name, when that makes a free one.
			await claimNameAddress(sql, deps.channelRoutes.mailDomain, (await readAccount(sql, principal.accountId)).handle, created.id, principal.accountId, fields.name);
			// A Chief of Staff (spec section 11) is the template that uses the management tools.
			if (template?.manager) {
				const store = new SettingsStore(sql, principal.accountId, created.id);
				await store.write({ ...(await store.read()), manager: true });
			}
			// A template's routines arrive paused, with no trigger until the user adds one.
			for (const routine of template?.routines ?? [])
				await new RoutineStore(sql, principal.accountId, created.id).create({ name: routine.name, prompt: routine.prompt, triggers: [], grant: { actions: [], targets: [], limits: {} }, active: false });
			return botEntity(sql, principal.accountId, created.id);
		}),
	);
	// Preparation is on unless turned off: its heartbeat starts now.
	if (bot.preparation) await preparationChanged(deps.nudges, principal.accountId, bot.id, true);
	return changed(deps, principal, bot);
}

export const HANDLERS: Handlers = {
	getAccount: async (deps, principal) => inAccount(deps, principal, (sql) => readAccount(sql, principal.accountId)),
	updateAccount: async (deps, principal, patch) => inAccount(deps, principal, (sql) => updateAccount(sql, principal.accountId, defined(patch))),
	claimHandle: async (deps, principal, { handle }) => ({ result: await claimHandle(deps.database, principal.accountId, handle) }) as RouteResponse<"claimHandle">,
	listSignInMethods: async (deps, principal) => {
		const { rows } = await inAccount(deps, principal, (sql) =>
			sql.query<{ provider: string; email: string | null }>("SELECT provider, email FROM identities WHERE account_id = $1", [principal.accountId]),
		);
		const label = { github: "GitHub", google: "Google", email: "Email code" } as Record<string, string>;
		const passkeys = await inAccount(deps, principal, (sql) =>
			sql.query<{ id: string; name: string | null; created_at: string }>("SELECT id, name, created_at FROM passkeys ORDER BY created_at"),
		);
		return {
			methods: rows
				.filter((row) => row.provider in label)
				.map((row) => ({ kind: row.provider as "github" | "google" | "email", label: row.email ? `${label[row.provider]} (${row.email})` : label[row.provider]! })),
			passkeys: passkeys.rows.map((row) => ({ id: row.id, name: row.name ?? "Passkey", createdAt: Number(row.created_at) })),
		};
	},
	listDevices: async (deps, principal) => ({ devices: await inAccount(deps, principal, (sql) => listDevices(sql, principal.sessionId)) }),
	signOutDevice: async (deps, principal, { id }) => {
		const ended = await inAccount(deps, principal, async (sql) => {
			const named = (await listDevices(sql, principal.sessionId)).find((device) => device.id === id && !device.current);
			if (!named) return 0;
			const count = await signOutDevices(sql, principal.sessionId, id);
			if (count) await recordSecurityEvent(sql, principal.accountId, { kind: "sign-in", text: `Signed out ${named.name}` });
			return count;
		});
		if (!ended) throw new HttpError(404, "not_found", "That device is not signed in.");
		return { ok: true };
	},
	signOutOtherDevices: async (deps, principal) => ({
		signedOut: await inAccount(deps, principal, async (sql) => {
			const count = await signOutDevices(sql, principal.sessionId);
			if (count)
				await recordSecurityEvent(sql, principal.accountId, { kind: "sign-in", text: `Signed out ${count} other ${count === 1 ? "device" : "devices"}` });
			return count;
		}),
	}),
	listApiKeys: async (deps, principal) => ({ keys: await inAccount(deps, principal, (sql) => listApiKeys(sql)) }),
	createApiKey: async (deps, principal, input) => {
		try {
			return await inAccount(deps, principal, async (sql) => {
				const made = await createApiKey(sql, principal.accountId, input);
				await recordSecurityEvent(sql, principal.accountId, {
					kind: "api-key",
					text: `Made the API key "${made.apiKey.name}" (${made.apiKey.scope === "work" ? "sends work" : "reads only"}, ends ${made.apiKey.hint})`,
				});
				return made;
			});
		} catch (error) {
			if (error instanceof ApiKeyError) throw new HttpError(400, error.code, error.message);
			throw error;
		}
	},
	revokeApiKey: async (deps, principal, { id }) => {
		const revoked = await inAccount(deps, principal, async (sql) => {
			const key = await revokeApiKey(sql, id);
			if (key) await recordSecurityEvent(sql, principal.accountId, { kind: "api-key", text: `Revoked the API key "${key.name}" (ends ${key.hint})` });
			return key;
		});
		if (!revoked) throw new HttpError(404, "not_found", "That key is not live.");
		return { ok: true };
	},
	listApiTasks: async (deps, principal) => ({ tasks: await inAccount(deps, principal, (sql) => listApiTasks(sql, { limit: 30 })) }),
	issueTicket: async (deps, principal, { scope }) => ({
		ticket: await issueTicket(deps.sessionSecret, principal, scope, TICKET_TTL_MS),
		expiresAt: Date.now() + TICKET_TTL_MS,
	}),
	getOnboarding: async (deps, principal) => inAccount(deps, principal, (sql) => onboarding(sql, principal.accountId)),
	listProviders: async (deps, principal) => ({ providers: await listProviders(deps.models, deps.credentials(principal.accountId)) }),
	connectProvider: async (deps, principal, { provider, apiKey, env: settings }) => {
		if (!apiKey) throw new HttpError(400, "sign_in_on_desktop", "connect this provider from the desktop app");
		return providerCall(async () => connectApiKey(providerAccess(deps, principal), provider, apiKey, checkedFields(provider, settings)));
	},
	disconnectProvider: async (deps, principal, { provider }) => {
		await disconnectProvider(deps.database, deps.credentials(principal.accountId), principal.accountId, provider);
		return { ok: true };
	},
	beginEnrollment: async (deps, principal, { provider }) => inAccount(deps, principal, (sql) => beginEnrollment(sql, principal.accountId, provider)),
	completeEnrollment: async (deps, principal, { provider, token, credential }) => {
		const result = await completeEnrollment(providerAccess(deps, principal), provider, token, credential as never);
		if (!result) throw new HttpError(410, "enrollment_expired", "start connecting again");
		return result;
	},
	beginSignIn: async (deps, principal, { provider }) => {
		if (!hasWebSignIn(provider)) throw new HttpError(400, "sign_in_on_desktop", "this sign-in is in the desktop app");
		return deps.signIns.begin(principal, provider);
	},
	readSignIn: async (deps, principal, { provider }) => deps.signIns.read(principal, provider),
	answerSignIn: async (deps, principal, { provider, value }) => deps.signIns.answer(principal, provider, value),
	cancelSignIn: async (deps, principal, { provider }) => {
		await deps.signIns.cancel(principal, provider);
		return { ok: true };
	},
	listModels: async (deps, principal) => ({
		models: await listModels(
			deps.models,
			deps.credentials(principal.accountId),
			await accountModelsWithLocal(localModelsConfig(deps), principal.accountId),
		),
	}),
	listSecurityEvents: async (deps, principal) => ({ events: await inAccount(deps, principal, (sql) => listSecurityEvents(sql)) }),
	getApprovalSettings: async (deps, principal) => inAccount(deps, principal, (sql) => approvalSettings(sql, principal.accountId)),
	updateApprovalSettings: async (deps, principal, patch) => inAccount(deps, principal, (sql) => updateApprovalSettings(sql, principal.accountId, defined(patch))),
	replayApprovalRule: async (deps, principal, { list, rule }) => inAccount(deps, principal, (sql) => replayRule(sql, principal.accountId, list, rule)),

	listApprovals: async (deps, principal, { botId }) => {
		const approvals = await inAccount(deps, principal, async (sql) => {
			const ids = botId ? [await ownedBot(sql, botId)] : (await sql.query<{ id: string }>("SELECT id FROM bots ORDER BY created_at")).rows.map((row) => row.id);
			const all = [];
			for (const id of ids) all.push(...(await botApprovals(sql, id)).map(clientApproval));
			return all;
		}).catch((error: unknown) => {
			if (error instanceof BotError) throw new HttpError(error.status, error.code, error.message);
			throw error;
		});
		return { approvals };
	},
	answerApproval: async (deps, principal, { id, decision, passkey }) => {
		// Row-level security finds it among the account's bots; another account's approval is none at all.
		const approval = await inAccount(deps, principal, (sql) => getApproval(sql, id));
		if (!approval) throw notFound(`approval ${id}`);
		// A purchase is allowed only with the owner's passkey for this approval.
		const answered = await answerClientApproval(deps.gateContext(principal, approval.botId), id, decision, passkey);
		// Not answered (the Always allow list is full): the card and its inbox item still wait.
		if (answered.result === "full") return answered;
		// The computer card told the bot it would hear the answer: a no is an answer too, or it waits for ever.
		if (decision === "deny" && approval.action.tool === "computer.use")
			await deps.tellBot(principal.accountId, approval.botId, COMPUTER_DENIED_NOTE, `computer-denied:${id}`);
		// Answered anywhere, its inbox item is done.
		await resolveInboxItem(deps.inbox, principal.accountId, { approvalId: id });
		await deps.cardsChanged(principal.accountId, approval.botId);
		return answered;
	},

	listVault: async (deps, principal) => ({ items: await inAccount(deps, principal, (sql) => vaultList(sql)) }),
	putVault: async (deps, principal, item) => {
		try {
			return await inAccount(deps, principal, (sql) => vaultPut(sql, deps.kek, principal.accountId, item, deps.devVaultOrigins));
		} catch (error) {
			// What is wrong with the item (a blocked variable name, too many fields) is for the person to fix.
			if (error instanceof VaultInputError) throw new HttpError(400, "invalid", error.message.slice(0, 200));
			throw error;
		}
	},
	deleteVault: async (deps, principal, { id }) => {
		await inAccount(deps, principal, (sql) => vaultDelete(sql, principal.accountId, id));
		return { ok: true as const };
	},

	listBots: async (deps, principal, { archived }) => ({
		...(await inAccount(deps, principal, (sql) => listBots(sql, principal.accountId, archived ?? false))),
		groups: await inAccount(deps, principal, (sql) => listGroups(sql, principal.accountId)),
	}),
	createBot: (deps, principal, request) => newBot(deps, principal, request),
	listInstructionVersions: async (deps, principal, { botId }) => ({
		versions: await botCall(() =>
			inAccount(deps, principal, async (sql) => instructionVersions(sql, principal.accountId, await ownedBot(sql, botId))),
		),
	}),
	listManagedBots: async (deps, principal, { botId }) => ({
		bots: await botCall(() =>
			inAccount(deps, principal, async (sql) => {
				const ids = await managedBotIds(sql, await ownedBot(sql, botId));
				return Promise.all(ids.map((id) => botEntity(sql, principal.accountId, id)));
			}),
		),
	}),
	setManagedBots: async (deps, principal, { botId, botIds }) => {
		const bots = await botCall(() =>
			inAccount(deps, principal, async (sql) => {
				await setManagedBots(sql, botId, botIds);
				return Promise.all(botIds.map((id) => botEntity(sql, principal.accountId, id)));
			}),
		);
		for (const bot of bots) await changed(deps, principal, bot);
		return { bots };
	},
	getBot: async (deps, principal, { botId }) =>
		botCall(() => inAccount(deps, principal, async (sql) => botEntity(sql, principal.accountId, await ownedBot(sql, botId)))),
	updateBot: async (deps, principal, { botId, ...patch }) => {
		await refuseUnknownModel(deps, principal, patch.model);
		const bot = await botCall(() =>
			inAccount(deps, principal, async (sql) => {
				const before = patch.name !== undefined ? (await botEntity(sql, principal.accountId, await ownedBot(sql, botId))).name : undefined;
				const updated = await updateBot(sql, principal.accountId, botId, defined(patch) as Partial<Bot>);
				if (before === undefined || updated.name === before) return updated;
				// A new name brings its address; the old one keeps delivering.
				await claimNameAddress(sql, deps.channelRoutes.mailDomain, (await readAccount(sql, principal.accountId)).handle, botId, principal.accountId, updated.name);
				return botEntity(sql, principal.accountId, botId);
			}),
		);
		if (patch.model !== undefined) await deps.modelChanged(principal, botId, bot.model);
		// Its tools follow its powers and the owner's switches, from its next request.
		if (patch.computerAccess !== undefined || patch.disabledTools !== undefined || patch.approvals !== undefined)
			await deps.connectorRoutes.toolsChanged(botId);
		// Automatic preparation turned on starts its heartbeat now; turned off stops it.
		if (patch.preparation !== undefined) await preparationChanged(deps.nudges, principal.accountId, botId, patch.preparation);
		return changed(deps, principal, bot);
	},
	listBotTools: async (deps, principal, { botId }) => {
		await botCall(() => inAccount(deps, principal, (sql) => ownedBot(sql, botId)));
		return { tools: await deps.toolChoices(principal.accountId, botId) };
	},
	setBotApps: async (deps, principal, { botId, appIds }) => {
		const bot = await botCall(() => inAccount(deps, principal, (sql) => updateBot(sql, principal.accountId, botId, { appIds })));
		// Its app tools follow its apps, from its next request.
		await deps.connectorRoutes.toolsChanged(botId);
		return changed(deps, principal, bot);
	},
	archiveBot: async (deps, principal, { botId }) =>
		changed(deps, principal, await botCall(() => inAccount(deps, principal, (sql) => setBotFlags(sql, principal.accountId, botId, { archived: true, pinned: false })))),
	restoreBot: async (deps, principal, { botId }) =>
		changed(deps, principal, await botCall(() => inAccount(deps, principal, (sql) => setBotFlags(sql, principal.accountId, botId, { archived: false })))),
	// Pause: what the bot is doing stops, as Stop does, and nothing new starts until Resume. Everything is kept.
	pauseBot: async (deps, principal, { botId }) => {
		const bot = await botCall(() => setPaused(deps.pool, deps.database, deps.routineRoutes.config.runner(), principal.accountId, botId, true));
		await deps.cardsChanged(principal.accountId, botId);
		return bot;
	},
	resumeBot: async (deps, principal, { botId }) => {
		const bot = await botCall(() => setPaused(deps.pool, deps.database, deps.routineRoutes.config.runner(), principal.accountId, botId, false));
		await deps.cardsChanged(principal.accountId, botId);
		return bot;
	},
	markUnread: async (deps, principal, { botId, unread }) => {
		const bot = await botCall(() =>
			inAccount(deps, principal, async (sql) => {
				const current = await botEntity(sql, principal.accountId, await ownedBot(sql, botId));
				return setBotFlags(sql, principal.accountId, botId, { unread: unread ? Math.max(1, current.unread) : 0 });
			}),
		);
		return changed(deps, principal, bot);
	},
	setPins: async (deps, principal, { itemIds }) => ({
		itemIds: await inAccount(deps, principal, (sql) => new AccountState(sql, principal.accountId).setPins(itemIds)),
	}),
	setSections: async (deps, principal, { sections }) => ({
		sections: await inAccount(deps, principal, (sql) => new AccountState(sql, principal.accountId).setSections(sections)),
	}),
	listTemplates: async () => ({ templates: TEMPLATES }),

	getHistory: async (deps, principal, { botId, before, limit }) => {
		await botCall(() => inAccount(deps, principal, (sql) => ownedBot(sql, botId)));
		return historyPage(viewOfFrames(await framesSince(deps.pool, principal.accountId, botId, undefined)), before, limit);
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
	...CONNECTOR_HANDLERS,
	...CHANNEL_HANDLERS,
	...ROUTINE_HANDLERS,
	...MEMORY_HANDLERS,
	...NUDGE_HANDLERS,
	...SKILL_HANDLERS,
	...PAGE_HANDLERS,
	...INBOX_HANDLERS,
	...GROUP_HANDLERS,
	...BILLING_HANDLERS,
	...CODING_HANDLERS,
	...COMPUTER_HANDLERS,
	...RECIPE_HANDLERS,
	...BOARD_HANDLERS,
	...ACCOUNT_HANDLERS,
	...THREAD_HANDLERS,
	...SETTINGS_HANDLERS,
};
