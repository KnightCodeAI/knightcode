// Bots on Node: what a bot's harness runs with in whichever process holds it.
export {
	adapterFor,
	type BotActionsConfig,
	cardsChanged,
	DELIVERY_BACKUP_MS,
	gateContext,
	markFromOthers,
	OTHERS_KEY,
	ownerSpoke,
	RUN_KEY,
	viewExtras,
} from "./actions.ts";
export { setPaused } from "./pause.ts";
export {
	accountConnectors,
	botApps,
	checkBotTool,
	connectorAdapter,
	learnStyleFromGmail,
	toolsChanged,
} from "./connectors.ts";
export { type BotHost, type BotHostConfig, createBotHost } from "./host.ts";
export {
	type BotChannelsConfig,
	channelInputAdmitted,
	channelToBot,
	deliverReplies,
	emailWriteAdapter,
	tellWaitingChats,
} from "./channels.ts";
export {
	type BotRoutinesConfig,
	dispatchEvent,
	fireDue,
	fireRoutine,
	rearmBot,
	routineEvent,
	routinesChanged,
	routineInputAdmitted,
	routineOutcome,
	runGrant,
	storeWake,
} from "./routines.ts";
export { type BotMemoryConfig, emptyShared, SHARED_MEMORY, type SharedMemory } from "./memory.ts";
export {
	armNudges,
	armPreparedBots,
	type BotNudgesConfig,
	botNudges,
	controlPrepared,
	forgetAppNudges,
	getPrepared,
	nudgeAppEvent,
	NUDGE_ENTRY,
	preparationChanged,
	preparedView,
	runNudges,
} from "./nudges.ts";
export {
	addInboxItem,
	type BotInboxConfig,
	flushPushes,
	needsYouChanged,
	notifyOwner,
	ownerPresence,
	type PushKeys,
	pushKeysFrom,
	resolveInboxItem,
} from "./inbox.ts";
export {
	type BotGroupsConfig,
	GROUP_REACTIONS,
	groupChanged,
	groupRunning,
	groupTurn,
	groupView,
	runGroup,
} from "./groups.ts";
export { type SelfSettingsConfig, undoOwnSettings, updateOwnSettings } from "./self-settings.ts";
export { FLEET_ACTIONS, fleetAdapter, fleetDeps, offeredToolNames, offerFleet } from "./fleet.ts";
export {
	type BotCodingConfig,
	checkCoding,
	type CodingReport,
	type CodingStartConfig,
	codingProblem,
	codingPullRequestClosed,
	codingRunLive,
	codingStatus,
	runModel,
	stopCodingRun,
} from "./coding.ts";
export {
	acquireComputer,
	armComputer,
	type BotComputersConfig,
	budgetChanged,
	computerAlarm,
	computerBrowser,
	computerClientState,
	computerDesktop,
	computerFillCard,
	computerFillLogin,
	computerStatus,
	CONTROL_IDLE_MS,
	CONTROL_RETURNED,
	controlCheckIn,
	CONTROL_HANDED_BACK,
	controlWaited,
	heartbeatHold,
	type HoldRefused,
	openComputerTransport,
	releaseHold,
	revokeScreens,
	saveComputer,
	screenBusy,
	setComputerControl,
	OWNER_HAS_CONTROL,
	startMaintenance,
} from "./computers.ts";
export {
	createScreens,
	type ScreenClient,
	type ScreenOpening,
	type Screens,
	type ScreensConfig,
	type ScreenSession,
} from "./computer-screens.ts";
export { type ComputerSettings, computerProviders, computerSettingsFrom } from "./computer-providers.ts";
export { type BotComputer, botComputer, COMPUTER_ALLOWED_KEY, computerAllowed } from "./bot-computer.ts";
export {
	armBankRenewal,
	type BotPaymentsConfig,
	purchaseAdapter,
	purchaseCredential,
	revokeBilling,
	verifySpend,
} from "./payments.ts";
export {
	type BotMessagesConfig,
	chainHop,
	copyFilesToComputer,
	receiveBotMessage,
	returnResults,
	sendBotMessage,
} from "./messages.ts";
export { beginPasskey, finishPasskey } from "./passkeys.ts";
export { checkStuck, STUCK_REMIND_MS, STUCK_STOP_MS } from "./stuck.ts";
export { stopTeaching } from "./teaching.ts";
export { answerOpenQuestions, answerOwnerCard, type OwnerAnswerConfig, releaseTakeover } from "./owner-cards.ts";
export { COMPUTER_MODEL, computerModel, SCREEN_TOOLS, setComputerModel } from "./computer-model.ts";
export {
	BACKUP_MODELS,
	backupModels,
	fallBack,
	type FallBackConfig,
	failureDetail,
	setBackupModels,
} from "./backup-models.ts";
