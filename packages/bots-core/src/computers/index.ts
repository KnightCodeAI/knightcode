// The computers topic (spec section 7): each account's shared computer and each bot's own, their holds and blocks of
// time, saves, screens, maintenance, the provider layer and the bot's browser and desktop tools.
export { BLOCKED_HOSTS, BLOCKED_PORTS, CONNECTIONS_PER_SECOND, hostsBlock, netguardConfig } from "./abuse.ts";
export {
	browserOutput,
	clockOf,
	RECORDING_MAX_SECONDS,
	type TabRecording,
	type PointedElement,
	type BrowserRequest,
	type BrowserResult,
	type ComputerAccess,
	type ComputerRefusal,
	computerTools,
	type DesktopRequest,
	type DesktopResult,
	loginField,
	originMatches,
	outputText,
	type SavedLogin,
	signInNote,
} from "./browser-tools.ts";
export { browserStepLabel, desktopStepLabel } from "./screen-step.ts";
export { BROWSER_RUN_STEPS, browserRunTool, type BrowserRunTools, findRef } from "./browser-run.ts";
export {
	findSaved,
	metaSavedSteps,
	newSavedSteps,
	readSavedSteps,
	replaySteps,
	type SavedStep,
	type SavedSteps,
	savedStepsEntity,
	type SavedStepsStore,
	savedStepsText,
	savedStepsTool,
	stepLine,
	StepRecorder,
} from "./saved-steps.ts";
export {
	addHold,
	BLOCK_MS,
	computerMeta,
	type ComputerState,
	computerState,
	dropHold,
	type Hold,
	HOLD_TTL_MS,
	type HoldKind,
	holdsComputer,
	holdsOf,
	IDLE_MS,
	MAX_AWAKE_MS,
	nextDue,
	renewHold,
	setComputerMeta,
	type SleepReason,
} from "./computer-state.ts";
export { computerName, parseComputerName } from "./identity.ts";
export { type MaintenanceKind, type MaintenanceSteps, runMaintenance } from "./maintenance.ts";
export {
	botUserFor,
	type CapabilityUrl,
	chromeProfileDir,
	type ComputerProvider,
	SHARED_DIR,
	type SnapshotHandle,
	type VncChannel,
} from "./provider.ts";
export {
	Fenced,
	type Lease,
	type RestorePlan,
	type SaveRecord,
	SaveCoordinator,
	SNAPSHOT_TTL_MS,
} from "./save-coordinator.ts";
export {
	InputRecorder,
	issueScreenToken,
	SCREEN_TTL_MS,
	type ScreenGrant,
	type ScreenMode,
	verifyScreenToken,
	ViewOnlyFilter,
} from "./screens.ts";
export { isScreenModule } from "./screen-assets.ts";
export { keyChanges, screenFailure, screenPage } from "./screen-page.ts";
export { openWorkspace, saveWorkspace, type WorkspaceStore } from "./workspace.ts";
