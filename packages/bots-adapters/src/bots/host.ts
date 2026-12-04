// What a bot's harness runs with on Node, in whichever process holds the bot: its agent (the bot's extension and the
// account's models, its actions through the approval gate), its live view written to `bot_frames` for every process's
// sockets (the transcript with its cards, shown again when any process signals the cards changed), and its status and
// newest reply recorded for the account's bot list, each change sent as an account event; its apps' tools, part of
// the bot's extension, which is built again under the same name when any process signals that its apps changed; and
// its answers to chat apps and mail, sent when its work ends. The Worker's BotObject did this in the object
// (#startLive, #arm, #recordActivity, #installTools, #deliverReplies); here the holder does it, so a bot behaves the
// same on any process.
import type { AssistantMessage } from "@knightcode/ai";
import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import { encodeFrame, previewLine, type ServerFrame } from "@knightcode/bots-protocol";
import {
	type BotAgent,
	botExtensions,
	botModel,
	choosableTools,
	meta,
	type ModelsConfig,
	accountModels,
	noteActivity,
	noteBotSaid,
	noteCurrentTime,
	setBotStatus,
	setMeta,
	SettingsStore,
	updateBotTool,
} from "@knightcode/bots-core/bots";
import { progressLine } from "@knightcode/bots-core/channels";
import { markOutside } from "@knightcode/bots-core/approvals";
import { actionsTool, recentActions } from "@knightcode/bots-core/actions";
import { publicOnlyFetch } from "../network/public-fetch.ts";
import { updateOwnSettings } from "./self-settings.ts";
import { fallBack, returnToOwnModel } from "./backup-models.ts";
import { accountModelsWithLocal } from "../desktop/local-models.ts";
import { desktopExec } from "../desktop/desktop.ts";
import type { DesktopRelay } from "../desktop/relay.ts";
import { myComputerTool } from "./my-computer.ts";
import { myScreenTools } from "./my-screen.ts";
import { readAccount } from "@knightcode/bots-core/account";
import { availableImageModels, botKnowledge, botOutput, getFile, imageTool } from "@knightcode/bots-core/files";
import { accountCredentials, vaultDelete } from "@knightcode/bots-core/vault";
import {
	approvalSettings,
	computerChecker,
	gate,
	isOutside,
	noteChecker,
	rulesTool,
	siteChecker,
} from "@knightcode/bots-core/approvals";
import { fleetTools, messageBotTool, startHelperTool, teamText } from "@knightcode/bots-core/groups";
import { billingState, planCovered, recordUsage, usageByModel } from "@knightcode/bots-core/billing";
import {
	bankAccounts,
	bankAccountsTool,
	buyTool,
	checkLimits,
	fillCardTool,
	financeAvailable,
	paymentsAvailable,
} from "@knightcode/bots-core/payments";
import { addCard, patchCard } from "@knightcode/bots-core/threads";
import { pageTools, refreshRoutineWidgets } from "@knightcode/bots-core/pages";
import { myRoutinesTool } from "@knightcode/bots-core/routines";
import { boardTool, dispatchReady, ticketPrompt } from "@knightcode/bots-core/board";
import { ALONGSIDE, resumeAlongside, startAlongside } from "./alongside.ts";
import { meetingsTool } from "@knightcode/bots-core/meetings";
import { type BotMeetingsConfig, transcribeFile } from "../meetings/index.ts";
import { wakeRun } from "../runs/wake.ts";
import { inboxTools } from "@knightcode/bots-core/mail";
import { followComputerUse, returnFromComputer } from "./computer-model.ts";
import { prepareSkill, skillTools, stepLines } from "@knightcode/bots-core/skills";
import { readSavedSteps, savedStepsText } from "@knightcode/bots-core/computers";
import { isQuiet, LiveView, type ViewExtras } from "@knightcode/bots-core/threads";
import {
	appendAccountEvent,
	appendFrame,
	type Fanout,
	latestFrameVersion,
	scopedDatabase,
	topics,
} from "@knightcode/bots-db";
import type { ConnectorsConfig } from "@knightcode/bots-core/connectors";
import { createRegistry, type Extension, type Registry, type ToolRegistration, type Wake } from "@knightcode/durable";
import type { ObjectStorage } from "@knightcode/bots-ports";
import type pg from "pg";
import type { BotHarnessOptions, BotRunner, RunningBot } from "../runs/runner.ts";
import type { InputHooks } from "../runs/wake.ts";
import { type BotActionsConfig, cardsChanged, gateContext, postFiles, RUN_KEY, viewExtras } from "./actions.ts";
import { needsYouChanged, notifyOwner, type PushKeys } from "./inbox.ts";
import {
	botRequestAdmitted,
	type BotMessagesConfig,
	chainHop,
	otherBots,
	returnResults,
	sendBotMessage,
} from "./messages.ts";
import { type BotChannelsConfig, channelInputAdmitted, deliverReplies, sendProgress } from "./channels.ts";
import { ownerCards } from "./owner-cards.ts";
import { botVaultTools } from "./vault.ts";
import { botCodingTool, type CodingStartConfig } from "./coding.ts";
import { type BotMemoryConfig, helperOf, learnFromRun, memoryAgent, recallBeforeInput } from "./memory.ts";
import { checkFinished } from "./finish-check.ts";
import { reviewSkills } from "./skill-review.ts";
import { accountConnectors, botApps, checkBotTool } from "./connectors.ts";
import { fleetDeps, offerFleet } from "./fleet.ts";
import { type BotPaymentsConfig, purchaseCredential } from "./payments.ts";
import { type BotComputer, botComputer, checkedComputerTool, computerAllowed } from "./bot-computer.ts";
import type { BotComputersConfig } from "./computers.ts";
import {
	type BotRoutinesConfig,
	rearmBot,
	routinesChanged,
	routineInputAdmitted,
	routineOutcome,
	runGrant,
	storeWake,
} from "./routines.ts";
import {
	type BotNudgesConfig,
	botPreparedTools,
	observerExtension,
	resumeObserverCheck,
	startObserverCheck,
} from "./nudges.ts";

const context = BACKGROUND_CONTEXT;
/** At most one progress line every 20 seconds, so long work says where it is without flooding the chat. */
const PROGRESS_GAP_MS = 20_000;

/** The runner hooks of the bot host; pass them to `createBotRunner` (with the inputs' hooks after `onOpen`). */
export interface BotHost {
	/** Around each input the holder takes: recall before it, a chat's reply and a routine's grant after it. */
	inputHooks: InputHooks;
	harnessOptions(botId: string, accountId: string): Promise<BotHarnessOptions>;
	onOpen(bot: RunningBot): Promise<void>;
	onWake(bot: RunningBot, wake: Wake): Promise<void>;
	onClose(bot: RunningBot): Promise<void>;
	/** The bot's tools for its settings screen (not its apps', and update_bot is always on), each on or off. */
	toolChoices(botId: string, accountId: string): Promise<{ name: string; description: string; enabled: boolean }[]>;
}

interface Hosted {
	stopWatch(): Promise<unknown>;
	stopCards(): void;
	stopTools(): void;
	/** Frame writes, one at a time in version order. */
	writing: Promise<void>;
	/** The text of the newest answer this run, for the sidebar when the run ends. */
	lastReply?: string;
	/** This run is a routine run that said it found nothing new: its answer is not previewed or pushed. */
	quiet?: boolean;
	/** This run's provider responses, whose usage is recorded when its work ends. */
	responses: AssistantMessage[];
}

/** What the bots run with besides the database: the account's models, the file store's object storage and key. */
export interface BotHostConfig {
	/** Preparation sources beside each bot's own (the evals' made-up systems); none in a deployment. */
	observations?: BotNudgesConfig["observations"];
	models: ModelsConfig;
	storage: ObjectStorage;
	/** The key-encryption key (ENCRYPTION_KEY). */
	kek: CryptoKey;
	/** Where the holder hears that a bot's cards changed, from any process. */
	fanout: Pick<Fanout, "subscribe">;
	/** Adapters for outward actions other topics register, by tool. */
	adapters?: BotActionsConfig["adapters"];
	/** Queues the backup delivery of approved actions. */
	jobs: BotActionsConfig["jobs"];
	/** Tells a bot something for the model only (an allowed action failed); see `BotActionsConfig.tellBot`. */
	tellBot?: BotActionsConfig["tellBot"];
	/** The account's connectors: the bot's app tools and their adapters. Without it a bot has no apps. */
	connectors?: Omit<ConnectorsConfig, "database" | "storage">;
	/** The chat apps and mail: answers go back to the chat they came from, send_email delivers. */
	channels?: BotChannelsConfig;
	/** The runner the bots run in: a routine fires through it, and a run's grant is read from its harness. */
	runner(): BotRunner;
	/** The GitHub App, for the bot's comments posted as the app. */
	githubApp?: BotActionsConfig["githubApp"];
	/** Web Push: a bot finishing or needing input pushes to the owner's devices. */
	push?: PushKeys;
	/** Payments and bank data: buy and bank_accounts where they are offered, and a purchase's delivery. */
	payments?: BotPaymentsConfig;
	/** The owner's desktop app, reached through the relay: run_on_my_computer and local models. Without it, neither. */
	desktop?: DesktopRelay;
	/** The computers: a bot with computer access gets its shell, files, browser and desktop. Without it, none. */
	computers?: BotComputersConfig;
	/** Development only: local origins vault credentials may be used with over plain HTTP. */
	devVaultOrigins?: readonly string[];
	/** Coding runs on the bots' computers: start_coding_task for a bot with computer access. */
	coding?: CodingStartConfig;
	/** The operator's key for web search (EXA_API_KEY); without it search is keyless and rate limited. */
	searchKey?: string;
	/** Meetings: the meeting-bot service (joining calls) and where recordings are transcribed. */
	meetings?: BotMeetingsConfig;
}

/** The host over `pool`. */
export function createBotHost(pool: pg.Pool, config: BotHostConfig): BotHost {
	const database = scopedDatabase(pool);
	const files = { database, storage: config.storage, kek: config.kek };
	const connectors: ConnectorsConfig | undefined = config.connectors && {
		...config.connectors,
		database,
		storage: config.storage,
	};
	const actions: BotActionsConfig = {
		pool,
		database,
		models: config.models,
		kek: config.kek,
		jobs: config.jobs,
		...(config.adapters ? { adapters: config.adapters } : {}),
		...(config.tellBot ? { tellBot: config.tellBot } : {}),
		...(connectors ? { connectors } : {}),
		...(config.channels ? { channels: config.channels } : {}),
		harnessOf: (botId) => config.runner().held(botId)?.harness,
		...(config.githubApp ? { githubApp: config.githubApp } : {}),
		...(config.push ? { push: config.push } : {}),
		...(config.payments ? { payments: config.payments } : {}),
		...(config.devVaultOrigins ? { devVaultOrigins: config.devVaultOrigins } : {}),
		...(config.coding ? { coding: config.coding } : {}),
		...(config.meetings ? { meetings: config.meetings } : {}),
	};
	const routines: BotRoutinesConfig = {
		pool,
		database,
		runner: config.runner,
		jobs: config.jobs,
		...(config.push ? { push: config.push } : {}),
		...(connectors
			? {
					appEventsChanged: (accountId: string) =>
						accountConnectors(connectors, config.kek, accountId)
							.syncAppTriggers()
							.then(() => undefined),
				}
			: {}),
	};
	const memoryConfig: BotMemoryConfig = { database, models: config.models, kek: config.kek };
	const nudges: BotNudgesConfig = {
		pool,
		database,
		models: config.models,
		kek: config.kek,
		jobs: config.jobs,
		runner: config.runner,
		...(connectors ? { connectors } : {}),
		...(config.push ? { push: config.push } : {}),
		...(config.observations ? { observations: config.observations } : {}),
	};
	// Each bot's observer extension, as last built: the observer conversation resolves it by name.
	const observers = new Map<string, Extension>();
	const messages: BotMessagesConfig = {
		pool,
		database,
		runner: config.runner,
		files: { database, storage: config.storage, kek: config.kek },
		...(config.computers ? { computers: config.computers } : {}),
	};
	const fallBackConfig = {
		pool,
		database,
		models: config.models,
		kek: config.kek,
		...(config.desktop ? { relay: config.desktop } : {}),
	};
	const hosted = new Map<string, Hosted>();
	const delivering = new Map<string, Promise<void>>();
	// The extensions and registry a bot's harness opened with, until onOpen takes them into the bot's entry.
	const opening = new Map<string, { extensions: Extension[]; registry: Registry }>();
	const settingsOf = (botId: string, accountId: string) =>
		database.account(accountId, (sql) => new SettingsStore(sql, accountId, botId).read());
	/**
	 * The bot's extensions with its apps as they are now. An app that cannot be listed now (a server down, the provider
	 * not answering) leaves the bot its other tools.
	 */
	// Each held bot's subscription to its account's local model changes.
	const modelRefresh = new Map<string, () => void>();
	// Each bot's choosable tools as last built, for its settings screen.
	const choices = new Map<string, { name: string; description: string }[]>();
	// When each bot last sent a progress line to its waiting chats.
	const progressAt = new Map<string, number>();
	// When each bot last stored that its model answered.
	const aliveAt = new Map<string, number>();
	// Each bot's computer, while this process holds the bot.
	const computers = new Map<string, BotComputer>();
	const computerOf = async (botId: string, accountId: string) => {
		if (!config.computers) return undefined;
		const existing = computers.get(botId);
		if (existing) return existing;
		const made = await botComputer(config.computers, actions, { storage: config.storage }, accountId, botId);
		computers.set(botId, made);
		return made;
	};
	const extensionsOf = async (botId: string, accountId: string) => {
		const apps = connectors
			? await botApps(connectors, actions, accountId, botId).catch((error: unknown) => {
					console.error(`bot ${botId}: its apps were not loaded`, error);
					return undefined;
				})
			: undefined;
		const outside = () => database.account(accountId, (sql) => isOutside(sql, botId, RUN_KEY));
		// The conversation as the holder has it open (memory's tools run only in a run, where it is).
		const memory = memoryAgent(
			memoryConfig,
			accountId,
			botId,
			() => config.runner().held(botId)!.harness.root(context),
			outside,
			// A note's quote is kept only when the owner wrote it; one written after outside text waits unless reviewed.
			noteChecker(gateContext(actions, accountId, botId)),
		);
		const settings = await settingsOf(botId, accountId);
		const skills = skillTools({
			database,
			accountId,
			botId,
			outside,
			// A skill the bot saves is kept without anything personal, rewritten on its own model; without one, as written.
			prepare: async (draft) => {
				const helper = await helperOf(memoryConfig, accountId, botId);
				return helper ? prepareSkill(helper, draft) : draft;
			},
			// A skill's scripts and assets go on its computer, within the same rules as its other computer tools.
			...(settings.computerAccess && config.computers
				? { computer: { allowed: computerAllowed(actions, accountId, botId) } }
				: {}),
			apps: async () => {
				if (!connectors) return [];
				const appIds = (await settingsOf(botId, accountId)).appIds ?? [];
				const entries = await accountConnectors(connectors, config.kek, accountId).catalog({ ids: appIds });
				return entries.map((entry) => ({ name: entry.name, connected: entry.connection?.status === "connected" }));
			},
			presets: async () => (connectors ? accountConnectors(connectors, config.kek, accountId).helperPresets() : []),
			changed: () => cardsChanged(pool, botId),
		});
		// Images, when one of the account's own providers has an image model.
		const cloudModels = accountModels(config.models, accountCredentials(database, config.kek, accountId));
		const images = await availableImageModels(cloudModels);
		// Buying and bank data only where they are offered (the account's country).
		const country = await database.account(accountId, async (sql) => (await billingState(sql, accountId)).country);
		const payments = config.payments;
		const bank = payments?.bank;
		const money = [
			...(payments && paymentsAvailable(payments.stripe.paymentsCountries, country)
				? [
						buyTool({
							spendCheck: (amount) => database.account(accountId, (sql) => checkLimits(sql, botId, amount)),
							gate: (intent, options) => gate(gateContext(actions, accountId, botId), intent, options),
						}),
						...(settings.computerAccess && config.computers
							? [
									fillCardTool({
										credential: (approvalId) => purchaseCredential(payments, database, accountId, botId, approvalId),
										fill: async (ref, value, label) => {
											const computer = await computerOf(botId, accountId);
											if (!computer) return { error: "This bot has no computer." };
											return computer.fillCard(ref, value, label);
										},
									}),
								]
							: []),
					]
				: []),
			...(bank && financeAvailable(country)
				? [bankAccountsTool(() => bankAccounts({ database, kek: config.kek, bank }, accountId))]
				: []),
		];
		// The bot's own tools, which a helper gets less the excluded ones (start_helper reads them when called).
		let ownTools: readonly ToolRegistration[] = [];
		const helper = {
			...startHelperTool({
				tools: () => ownTools,
				// The helper runs in this bot's harness, under the same run's outside mark.
				inherit: async () => {},
				presets: async () => (connectors ? accountConnectors(connectors, config.kek, accountId).helperPresets() : []),
				card: async (helperId, card) => {
					const id = `helper-${helperId}`;
					await database.account(accountId, async (sql) => {
						if (!(await patchCard(sql, botId, id, () => ({ type: "helper", ...card }))))
							await addCard(sql, accountId, botId, { type: "helper", ...card }, Date.now(), id);
					});
					await cardsChanged(pool, botId);
				},
			}),
			deferred: true as const,
		} as ToolRegistration;
		const agent: BotAgent = {
			...(apps ? { apps } : {}),
			settings: () => settingsOf(botId, accountId),
			computer: settings.computerAccess && config.computers !== undefined,
			web: {
				transport: publicOnlyFetch(),
				...(config.searchKey ? { searchKey: config.searchKey } : {}),
				// Web text in the run: the outside mark, as any page the bot reads.
				entered: () => database.account(accountId, (sql) => markOutside(sql, accountId, botId, RUN_KEY, "web")),
				// After outside text, an address on a site the owner did not name is checked before it is fetched.
				checkSite: siteChecker(gateContext(actions, accountId, botId)),
				// A picture it fetches reaches a model that reads images as the picture.
				seesImages: async () => {
					const model = await database.account(accountId, (sql) => botModel(sql, botId));
					const models = accountModels(config.models, accountCredentials(database, config.kek, accountId));
					return model !== undefined && (models.getModel(model.provider, model.modelId)?.input ?? []).includes("image");
				},
			},
			disabled: settings.disabledTools ?? [],
			knowledge: botKnowledge(files, accountId, botId),
			gate: (intent, options) => gate(gateContext(actions, accountId, botId), intent, options),
			memory: memory.memory,
			skills: skills.section,
			// The browser tasks it saved as steps, by label, so it replays one instead of doing it again by hand.
			...(settings.computerAccess && config.computers
				? {
						savedSteps: async () =>
							savedStepsText(await database.account(accountId, (sql) => readSavedSteps(sql, botId))),
					}
				: {}),
			// The owner's other bots by name, so it can message the right one.
			team: async () => teamText(await otherBots(database, accountId, botId)),
			tools: [
				// What the bot did outside its chat and how each went, from the record of its actions.
				actionsTool((since) => database.account(accountId, (sql) => recentActions(sql, botId, since))),
				// The owner's rules, read and changed from chat; a change always shows them before and after.
				rulesTool({
					gate: (intent, options) => gate(gateContext(actions, accountId, botId), intent, options),
					read: () => database.account(accountId, async (sql) => (await approvalSettings(sql, accountId)).rules ?? ""),
					...(connectors
						? { check: (tool, target) => checkBotTool(connectors, actions, accountId, botId, tool, target) }
						: {}),
				}),
				updateBotTool((input) =>
					updateOwnSettings(
						{
							pool,
							database,
							models: config.models,
							kek: config.kek,
							...(config.channels?.mailDomain ? { mailDomain: config.channels.mailDomain } : {}),
							...(config.desktop ? { relay: config.desktop } : {}),
						},
						accountId,
						botId,
						input,
					),
				) as ToolRegistration,
				// Commands on the owner's own computer, through the desktop app; one session per build of the tools.
				...(config.desktop
					? [
							// After outside text, a command on the owner's computer is checked before it runs.
							checkedComputerTool(
								myComputerTool((session, command) =>
									desktopExec(config.desktop!, accountId, { botId, session, command }),
								),
								computerChecker(gateContext(actions, accountId, botId)),
							),
							// Their screen: looking needs no check; typing and keys after outside text are checked first.
							...myScreenTools(
								(session, command) => desktopExec(config.desktop!, accountId, { botId, session, command }),
								// The owner's keep-out list, read again before each look or step.
								() => database.account(accountId, async (sql) => (await readAccount(sql, accountId)).keptOutApps ?? []),
							).map((tool) =>
								tool.name === "my_screen_act"
									? checkedComputerTool(tool, computerChecker(gateContext(actions, accountId, botId)))
									: tool,
							),
						]
					: []),
				...memory.tools,
				// Its mailbox, where a bot has mail at all.
				...(config.channels?.mailDomain ? (inboxTools({ database, accountId, botId }) as ToolRegistration[]) : []),
				...skills.tools,
				messageBotTool({
					directory: { bots: () => otherBots(database, accountId, botId) },
					hop: () => chainHop(database, accountId, botId),
					// Files go from its own computer, when it has one.
					send: (message) =>
						sendBotMessage(
							messages,
							accountId,
							botId,
							message,
							settings.computerAccess
								? async (path) =>
										(await computerOf(botId, accountId))?.readFile(path) ?? { error: "This bot has no computer." }
								: undefined,
						),
				}) as ToolRegistration,
				// Work it prepared on its own: shown in the chat, and answered only in a run the owner's message started.
				...botPreparedTools(nudges, accountId, botId, async () => {
					if (await outside()) return false;
					if ((await chainHop(database, accountId, botId)) > 0) return false;
					const harness = config.runner().held(botId)?.harness;
					return !harness || !(await runGrant(database, harness, accountId, botId));
				}),
				...pageTools({
					database,
					accountId,
					botId,
					// A picture from the owner's files that the page shows, embedded in it.
					image: async (fileId) => {
						const file = await getFile(files, accountId, fileId);
						return file && { mime: file.ref.mime, bytes: file.body };
					},
					// The card shows in the chat, and clients showing the page load its new version.
					saved: async (page) => {
						await cardsChanged(pool, botId);
						await appendAccountEvent(pool, accountId, { kind: "page", pageId: page.id, version: page.version });
					},
				}),
				// The owner's board: a ticket handed to another bot wakes it with the ticket.
				// Meeting notes: joining a call asks the owner first; a recording becomes a transcript with their AI keys.
				meetingsTool({
					database,
					accountId,
					botId,
					gate: (intent, options) => gate(gateContext(actions, accountId, botId), intent, options),
					...(config.meetings?.provider ? { provider: config.meetings.provider } : {}),
					transcribe: (fileId) =>
						transcribeFile(
							{
								files,
								credentials: (id) => accountCredentials(database, config.kek, id),
								...(config.meetings?.transcribeUrl ? { apiUrl: config.meetings.transcribeUrl } : {}),
							},
							accountId,
							fileId,
						),
					readOutside: () =>
						database.account(accountId, (sql) => markOutside(sql, accountId, botId, RUN_KEY, "channel")),
				}),
				boardTool({
					database,
					accountId,
					botId,
					bots: () =>
						database.account(
							accountId,
							async (sql) => (await sql.query<{ id: string; name: string }>("SELECT id, name FROM bots")).rows,
						),
					// The owner's open board shows what the bot did on it.
					changed: () => appendAccountEvent(pool, accountId, { kind: "board" }).catch(() => undefined),
					assigned: async (ticket, to) => {
						const name = await database.account(
							accountId,
							async (sql) => (await new SettingsStore(sql, accountId, botId).read()).name,
						);
						await wakeRun(pool, config.runner(), accountId, to, {
							requestId: `ticket:${ticket.id}:${ticket.updatedAt}`,
							content: ticketPrompt(ticket, name),
							whenBusy: "followUp",
						});
					},
				}),
				myRoutinesTool({
					database,
					accountId,
					botId,
					outside,
					// Its alarm follows its schedules, and its chat shows the change.
					changed: async (appEvents) => {
						await rearmBot(routines, accountId, botId);
						await cardsChanged(pool, botId);
						await routinesChanged(pool, accountId, botId);
						if (appEvents) await routines.appEventsChanged?.(accountId);
					},
					// The routine run in that conversation: the one beside the chat in its own, else the chat's.
					routineRun: async (conversationId) => {
						const held = config.runner().held(botId);
						const chat = held ? String((await held.harness.root(context)).id) : undefined;
						return database.account(accountId, async (sql) => {
							const beside = JSON.parse((await meta(sql, botId, ALONGSIDE)) || "null") as {
								requestId: string;
								conversationId?: string;
							} | null;
							if (beside?.conversationId === conversationId)
								return { requestId: beside.requestId, test: false, lane: "alongside" as const };
							if (chat !== undefined && conversationId !== chat) return undefined;
							const pending = JSON.parse((await meta(sql, botId, "routine_input")) || "null") as {
								requestId: string;
								submission?: string;
								run?: { test?: boolean };
							} | null;
							return pending?.submission
								? { requestId: pending.requestId, test: pending.run?.test === true, lane: "chat" as const }
								: undefined;
						});
					},
					quieted: () => {
						const entry = hosted.get(botId);
						if (!entry) return;
						// Words it wrote before saying so are not the run's report either.
						entry.quiet = true;
						entry.lastReply = undefined;
					},
				}),
				helper,
				...ownerCards(actions, settings.computerAccess ? config.computers : undefined, accountId, botId),
				...botVaultTools(actions, accountId, botId),
				// The management tools, offered in the owner's own runs (offerFleet).
				...(fleetTools(fleetDeps(actions, accountId, botId)) as ToolRegistration[]),
				...money,
				...(images.length > 0
					? [
							imageTool({
								models: cloudModels,
								available: images,
								save: botOutput(files, accountId, botId),
								post: postFiles(actions, accountId, botId),
							}),
						]
					: []),
				// Its computer: shell and files as its own OS user, its browser and desktop (when the owner gave it access).
				...(settings.computerAccess ? ((await computerOf(botId, accountId))?.tools() ?? []) : []),
				// KnightCode changing a repository on its computer, then a pull request in its name.
				...(settings.computerAccess && config.coding
					? [
							botCodingTool(
								config.coding,
								(intent, options) => gate(gateContext(actions, accountId, botId), intent, options),
								accountId,
								botId,
							),
						]
					: []),
			],
			onReply: (text) => {
				// PASS is the bot choosing to say nothing: no preview, no push and no routine widget shows it.
				const entry = hosted.get(botId);
				if (entry && !isQuiet(text) && !entry.quiet) entry.lastReply = text;
			},
			onToolCalls: (names) => {
				const bot = config.runner().held(botId);
				if (bot)
					void followComputerUse(database, bot, names).catch((error: unknown) =>
						console.error(`bot ${botId}: computer model`, error),
					);
			},
			onResponse: (message) => {
				hosted.get(botId)?.responses.push(message);
				// The model answered: the run is alive, for the stuck guard (stored at most once a minute).
				if (Date.now() - (aliveAt.get(botId) ?? 0) >= 60_000) {
					aliveAt.set(botId, Date.now());
					void database
						.account(accountId, (sql) => setMeta(sql, accountId, botId, "progress_at", String(Date.now())))
						.catch((error: unknown) => console.error(`bot ${botId}: stuck guard`, error));
				}
				// Words said before more tool calls are progress: a chat app waiting for the answer hears them too.
				const line = progressLine(message);
				const channels = config.channels;
				if (!line || !channels || Date.now() - (progressAt.get(botId) ?? 0) < PROGRESS_GAP_MS) return;
				progressAt.set(botId, Date.now());
				void sendProgress(database, channels, accountId, botId, line).catch((error: unknown) =>
					console.error(`bot ${botId}: progress`, error),
				);
			},
		};
		choices.set(
			botId,
			choosableTools(agent).map((tool) => ({ name: tool.name, description: tool.description })),
		);
		const { core, toolSearch } = botExtensions(agent);
		ownTools = core.tools ?? [];
		// The observer: who the bot is and what it remembers, and nothing of the chat's tools.
		observers.set(
			botId,
			observerExtension(nudges, accountId, botId, {
				identity: async () => {
					const current = await settingsOf(botId, accountId);
					return [
						`You are ${current.name}${current.purpose ? `, ${current.purpose}` : ""}.`,
						...(current.instructions ? ["", current.instructions] : []),
					].join("\n");
				},
				shared: memory.memory.shared,
				own: memory.memory.own,
				// Recorded when the bot's work ends, with the chat's.
				onResponse: (message) => hosted.get(botId)?.responses.push(message),
			}),
		);
		return [core, toolSearch];
	};

	return {
		/** The bot's tools for its settings screen (not its apps', and update_bot is always on), each on or off. */
		async toolChoices(botId: string, accountId: string) {
			// Built now, so a bot that has not run since it changed lists its tools as they are.
			await extensionsOf(botId, accountId);
			const off = new Set((await settingsOf(botId, accountId)).disabledTools ?? []);
			return (choices.get(botId) ?? []).map((tool) => ({ ...tool, enabled: !off.has(tool.name) }));
		},
		inputHooks: {
			beforeSubmit: async (bot, input) => {
				// The present moment, ahead of the input (it changes every turn, so it stays out of the cached prompt).
				await noteCurrentTime(database, bot, input.requestId, async (note) => {
					const root = await bot.harness.root(context);
					await root.submit(
						{
							type: "write",
							requestId: note.requestId,
							entry: { kind: note.kind, model: [{ role: "user", content: note.text, timestamp: Date.now() }] },
						},
						context,
					);
				});
				// A run starting on an idle bot starts on its own model, not a backup an earlier run fell back to.
				if (!bot.harness.wake().active) {
					// The browser steps a task saves are this run's.
					computers.get(bot.botId)?.newRun();
					await returnFromComputer(database, bot);
					await returnToOwnModel(fallBackConfig, bot);
				}
				await offerFleet(actions, bot, input);
				await recallBeforeInput(memoryConfig, bot, input);
			},
			observe: async (bot, input) => {
				if (!observers.has(bot.botId)) await extensionsOf(bot.botId, bot.accountId);
				await startObserverCheck(nudges, bot, input, observers.get(bot.botId)!);
			},
			// A routine due while the chat is busy runs beside it, with the chat's own tools.
			alongside: async (bot, input) => {
				const extensions = opening.get(bot.botId)?.extensions ?? (await extensionsOf(bot.botId, bot.accountId));
				await startAlongside({ pool, database, runner: config.runner }, bot, input, extensions);
			},
			onAdmitted: async (bot, input, id) => {
				await channelInputAdmitted(database, bot, input, id);
				await routineInputAdmitted(database, bot, input, id);
				await botRequestAdmitted(database, bot, input, id);
			},
		},
		async harnessOptions(botId, accountId) {
			const registry = createRegistry();
			const extensions = await extensionsOf(botId, accountId);
			for (const extension of extensions) registry.install(extension);
			// The observer conversation's extension, which the chat's agent never takes.
			registry.install(observers.get(botId)!);
			opening.set(botId, { extensions, registry });
			const localConfig = {
				pool,
				database,
				kek: config.kek,
				models: config.models,
				...(config.desktop ? { relay: config.desktop } : {}),
			};
			const models = await accountModelsWithLocal(localConfig, accountId);
			// The owner's local model servers changed: this bot's models follow from its next request.
			modelRefresh.get(botId)?.();
			modelRefresh.set(
				botId,
				config.fanout.subscribe(topics.accountModels(accountId), () => {
					void accountModelsWithLocal(localConfig, accountId)
						.then((fresh) => {
							for (const provider of models.getProviders())
								if (provider.id.startsWith("local-")) models.deleteProvider(provider.id);
							for (const provider of fresh.getProviders())
								if (provider.id.startsWith("local-")) models.setProvider(provider);
						})
						.catch((error: unknown) => console.error(`bot ${botId}: local models`, error));
				}),
			);
			// The account's own provider credentials: a connected provider answers, an OAuth sign-in refreshes as needed.
			return {
				models,
				registry,
				// Shell and file tools run on the bot's computer, as its own OS user, when it has access.
				env: async () =>
					(await settingsOf(botId, accountId)).computerAccess ? (await computerOf(botId, accountId))?.env : undefined,
			};
		},

		async onOpen(bot) {
			const { botId, accountId, harness } = bot;
			const { extensions, registry } = opening.get(botId)!;
			opening.delete(botId);
			// A preparation check that outlived the process that started it is followed here.
			void resumeObserverCheck(nudges, bot).catch((error: unknown) =>
				console.error(`bot ${botId}: preparation check`, error),
			);
			// So is a routine that was running beside the chat.
			void resumeAlongside({ pool, database, runner: config.runner }, bot).catch((error: unknown) =>
				console.error(`bot ${botId}: routine beside the chat`, error),
			);
			const model = await database.account(accountId, (sql) => botModel(sql, botId));
			const settings = await settingsOf(botId, accountId);
			// Created on the bot's first open with its model; afterwards the stored agent stands and changes arrive as
			// inputs (`configure`), so a reopened bot keeps what it was told.
			const root = await harness.root(context, {
				agent: {
					...(model ? { model } : {}),
					...(settings.thinking ? { thinkingLevel: settings.thinking as never } : {}),
					extensions,
				},
			});
			// The stored agent keeps the extensions it was created with: a bot made before one existed gets it added.
			const selected = new Set((await root.agent(context)).extensions.map((extension) => extension.name));
			const missing = extensions.filter((extension) => !selected.has(extension.name));
			if (missing.length > 0) await root.configure({ extensions: { add: missing } }, context);
			// The cards are read from Postgres before each projection that may change them; LiveView reads them synchronously.
			let extras: ViewExtras = await viewExtras(database, accountId, botId);
			const live = new LiveView(
				(query, limit, ctx) => root.entries(query, limit, undefined, ctx),
				() => extras,
			);
			// Versions continue after the newest stored one, so no socket mistakes this view's frames for older ones.
			live.version = Math.max(live.version, (await latestFrameVersion(pool, accountId, botId)) + 1);
			const watch = await root.watch(context);
			const entry: Hosted = {
				stopWatch: () => watch.stop(),
				stopCards: () => undefined,
				stopTools: () => undefined,
				writing: Promise.resolve(),
				responses: [],
			};
			hosted.set(botId, entry);
			const write = (frame: ServerFrame & { version: number }, kind: "view" | "ops") => {
				entry.writing = entry.writing
					.then(() => appendFrame(pool, accountId, botId, { version: frame.version, kind, frame: encodeFrame(frame) }))
					.catch((error: unknown) => console.error(`bot ${botId}: a frame was not stored`, error));
				return entry.writing;
			};
			live.update(watch.value);
			// A window that starts inside a run reaches back to its input, so the run keeps its row.
			await live.startAtInput(context);
			live.refresh();
			// The base every socket starts from: a full view at this instance's first version.
			await write({ type: "view", botId, version: live.version, view: live.view }, "view");
			// Awaiting each write is the backpressure: changes committed meanwhile arrive folded into the next call, so a
			// fast stream becomes fewer, larger frames rather than a queue of transactions.
			watch.start(async (call) => {
				if (call.kind !== "value") return;
				const delivery = live.update(call.value);
				if (delivery) await write({ ...delivery, botId } as ServerFrame & { version: number }, delivery.type);
			});
			// A card asked or answered anywhere: read the cards again and send what changed, in turn with the frames above.
			let refreshing = Promise.resolve();
			entry.stopCards = config.fanout.subscribe(topics.botCards(botId), () => {
				refreshing = refreshing
					.then(async () => {
						extras = await viewExtras(database, accountId, botId);
						const delivery = live.refresh();
						if (delivery) await write({ ...delivery, botId } as ServerFrame & { version: number }, delivery.type);
					})
					.catch((error: unknown) => console.error(`bot ${botId}: cards were not refreshed`, error));
			});
			// Its apps changed anywhere (the owner's settings, use_app): its app tools are built again, one rebuild at a time.
			let rebuilding = Promise.resolve();
			entry.stopTools = config.fanout.subscribe(topics.botTools(botId), () => {
				rebuilding = rebuilding
					// The bot's extension again, under its own name: a stored conversation resolves it by name.
					.then(async () => registry.install((await extensionsOf(botId, accountId))[0]!))
					.catch((error: unknown) => console.error(`bot ${botId}: its apps were not reloaded`, error));
			});
		},

		async onWake(bot, wake) {
			const { botId, accountId } = bot;
			// Every start and end of work passes here, so the bot list hears both at once, and the newest reply first.
			const status = wake.active ? "working" : "idle";
			const changed = await database.account(accountId, (sql) => setBotStatus(sql, accountId, botId, status));
			if (changed) await appendAccountEvent(pool, accountId, { kind: "bot-status", botId, status });
			const entry = hosted.get(botId);
			const reply = wake.active ? undefined : entry?.lastReply;
			// A run another bot's message started is bots talking: the owner is not pinged for it, and the sidebar keeps the
			// "Message from" line. Its answer to a result (what it asked another bot for came back) is for the owner.
			const bySomeBot =
				reply !== undefined &&
				(await chainHop(database, accountId, botId)) > 0 &&
				(await database.account(accountId, (sql) => meta(sql, botId, "chain_intent"))) !== "result";
			const preview = reply && !bySomeBot ? previewLine(reply) : undefined;
			if (entry && !wake.active) {
				entry.lastReply = undefined;
				entry.quiet = false;
			}
			if (preview && reply) {
				const at = Date.now();
				await database.account(accountId, async (sql) => {
					await noteActivity(sql, accountId, botId, preview, at);
					// What the owner's next message answers, for Auto-Review: a bare "yes" means what this proposed.
					await noteBotSaid(sql, accountId, botId, reply);
				});
				await appendAccountEvent(pool, accountId, { kind: "bot-activity", botId, preview, at });
			}
			// The alarm: stored so any process can arm it again, and armed now from it and the routines' deadlines.
			await storeWake(database, accountId, botId, wake);
			await rearmBot(routines, accountId, botId);
			if (wake.active) return;
			// Work done: a tab video still running ends and goes to the chat, then the computer may sleep once nothing else
			// holds it.
			const computer = computers.get(botId);
			void (async () => {
				await computer?.finishRecording().catch((error: unknown) => console.error(`bot ${botId}: tab video`, error));
				await computer?.release();
			})();
			// The next run starts its own count of quiet time, and credentials the owner gave for this task only are
			// deleted now its work has ended.
			aliveAt.delete(botId);
			await database
				.account(accountId, async (sql) => {
					await sql.query("DELETE FROM bot_meta WHERE bot_id = $1 AND key IN ('progress_at', 'stuck_reminded')", [
						botId,
					]);
					const ids = JSON.parse((await meta(sql, botId, "once_secrets")) || "[]") as string[];
					if (ids.length === 0) return;
					await setMeta(sql, accountId, botId, "once_secrets", "");
					for (const id of ids) await vaultDelete(sql, accountId, id);
				})
				.catch((error: unknown) => console.error(`bot ${botId}: end of work`, error));
			// What the run spent, per model, for the usage page; a routine's run counts for its routine. A model reached
			// through a subscription sign-in costs nothing per token: the plan covers it, so it shows no dollar cost.
			const responses = entry?.responses.splice(0) ?? [];
			const deltas = usageByModel(responses);
			// Its tool steps, for skills proposed from its work.
			const steps = stepLines(responses);
			const stopReason = (responses.at(-1) as { stopReason?: string } | undefined)?.stopReason;
			if (deltas.length > 0)
				await (async () => {
					const plans = new Set(
						(await accountCredentials(database, config.kek, accountId).list())
							.filter((item) => item.type === "oauth")
							.map((item) => item.providerId),
					);
					await database.account(accountId, async (sql) => {
						const routine = JSON.parse((await meta(sql, botId, "routine_input")) || "null") as {
							routineId?: string;
						} | null;
						await recordUsage(
							sql,
							accountId,
							planCovered(deltas, plans).map((delta) => ({
								...delta,
								botId,
								...(routine?.routineId ? { routineId: routine.routineId } : {}),
							})),
						);
					});
				})().catch((error: unknown) => console.error(`bot ${botId}: usage`, error));
			// Work done: the chats it answered hear the answer, and a routine's run is settled. One pass at a time, so an
			// answer is sent once.
			const channels = config.channels;
			// The finish check sent the bot on: the owner is pinged, and the board hands it work, when that run ends.
			let goingOn = false;
			const next = (delivering.get(botId) ?? Promise.resolve())
				.then(() => (channels ? deliverReplies(database, channels, bot) : undefined))
				.catch((error: unknown) => console.error(`bot ${botId}: chat replies`, error))
				// A run the model did not answer goes to the account's next backup model before anything else.
				.then(() => fallBack(fallBackConfig, bot))
				.catch((error: unknown) => {
					console.error(`bot ${botId}: backup model`, error);
					return false;
				})
				.then(async (continued) => {
					if (continued) return { continued };
					const routineId = await routineOutcome(routines, bot);
					// A task the owner gave that ended with work left goes on, once the check says so (not a routine's run,
					// nor bots talking).
					if (routineId || bySomeBot) return { routineId };
					const more = await checkFinished({ ...memoryConfig, pool, runner: config.runner }, bot, {
						reply,
						steps,
						stopReason,
					}).catch((error: unknown) => {
						console.error(`bot ${botId}: finish check`, error);
						return false;
					});
					goingOn = more;
					return { continued: more };
				})
				// A routine's answer is its latest output, which the owner's page widgets read (no model call).
				.then(async ({ routineId }: { routineId?: string; continued?: boolean } = {}) => {
					if (!routineId || !reply) return;
					const pages = await database.account(accountId, (sql) =>
						refreshRoutineWidgets(sql, accountId, `${botId}/${routineId}`, reply),
					);
					for (const page of pages)
						await appendAccountEvent(pool, accountId, { kind: "page", pageId: page.id, version: page.version });
				})
				.catch((error: unknown) => console.error(`bot ${botId}: routine outcome`, error))
				// The run answered: the owner's devices hear it (held while they are active).
				.then(() =>
					reply && !bySomeBot && !goingOn ? notifyOwner(actions, accountId, botId, "finish", reply) : undefined,
				)
				.catch((error: unknown) => console.error(`bot ${botId}: notify`, error))
				// Requests from other bots that this run answered: their results go back.
				.then(() => returnResults(messages, bot))
				.catch((error: unknown) => console.error(`bot ${botId}: bot results`, error))
				// Memory learns from the run (once per run, however many wakes end it).
				.then(async () =>
					learnFromRun(
						memoryConfig,
						bot,
						await database.account(accountId, (sql) => isOutside(sql, botId, RUN_KEY)),
						noteChecker(gateContext(actions, accountId, botId)),
					),
				)
				.catch((error: unknown) => console.error(`bot ${botId}: after run`, error))
				// A skill proposed from its recent work, when the owner asked for that and enough work has gathered.
				.then(async () => void (await reviewSkills({ ...memoryConfig, pool }, accountId, botId, steps)))
				.catch((error: unknown) => console.error(`bot ${botId}: skill review`, error))
				// Free again: a ready ticket on the board with nobody on it may come to this bot (or another free one).
				.then(async () => {
					if (goingOn) return;
					const handed = await database.account(accountId, (sql) =>
						dispatchReady(sql, accountId, { justFinished: botId }),
					);
					if (handed.length > 0) await appendAccountEvent(pool, accountId, { kind: "board" }).catch(() => undefined);
					for (const { ticket, botId: to } of handed)
						await wakeRun(pool, config.runner(), accountId, to, {
							requestId: `ticket:${ticket.id}:${ticket.updatedAt}`,
							content: ticketPrompt(ticket, "The board"),
							whenBusy: "followUp",
						});
				})
				.catch((error: unknown) => console.error(`bot ${botId}: board`, error));
			delivering.set(botId, next);
			await next;
			if (delivering.get(botId) === next) delivering.delete(botId);
		},

		async onClose(bot) {
			modelRefresh.get(bot.botId)?.();
			modelRefresh.delete(bot.botId);
			progressAt.delete(bot.botId);
			aliveAt.delete(bot.botId);
			await computers.get(bot.botId)?.release();
			computers.delete(bot.botId);
			const entry = hosted.get(bot.botId);
			hosted.delete(bot.botId);
			if (!entry) return;
			entry.stopCards();
			entry.stopTools();
			await entry.stopWatch();
			await entry.writing;
		},
	};
}
