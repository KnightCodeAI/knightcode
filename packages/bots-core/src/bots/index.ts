// Bots: their settings, the client's view of them, and the sidebar's flags for them.
export {
	accountBotIds,
	appsOffAfter,
	connectedApps,
	giveAppToBots,
	BotError,
	botEntity,
	TAB_RECORDING_KEY,
	botModel,
	checkManaged,
	createBot,
	instructionVersions,
	listBots,
	managedBotIds,
	managerUpdate,
	meta,
	nameTaken,
	noteActivity,
	noteBotSaid,
	noteOwnerRequest,
	ownedBot,
	isPaused,
	pausedText,
	ownerTexts,
	type OwnerWords,
	ownerWords,
	setBotFlags,
	setBotStatus,
	setManagedBots,
	setMeta,
	updateBot,
} from "./bots.ts";
export { abilitiesText, ALWAYS_ON, BOT_EXTENSION, type BotAgent, botExtensions, choosableTools } from "./agent.ts";
export { fenceOutsideResult, TRUSTED_TOOLS } from "./outside-results.ts";
export { currentTimeText, noteCurrentTime, ownerNow, TIME_ENTRY } from "./current-time.ts";
export { RepeatGuard, REPEAT_LIMIT } from "./repeat-guard.ts";
export { localProvider, localProviderId, withLocalModels } from "./local-models.ts";
export { type BotSnapshot, exportRecipe, type ImportPlan, importRecipe, type PlanItem } from "./recipes.ts";
export {
	OutsideText,
	type UpdateBotInput,
	modelCostNote,
	updateBotFromChat,
	updateBotTool,
	type UpdateRules,
	WidensPowers,
} from "./update-bot.ts";
export {
	accountModels,
	listModels,
	listProviders,
	type ModelsConfig,
	modelsConfigFrom,
	THINKING_CHOICES,
} from "./models.ts";
export { type BotSettings, SettingsStore } from "./settings.ts";
