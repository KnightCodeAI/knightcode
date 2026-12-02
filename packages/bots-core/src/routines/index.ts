// The routines topic (spec section 12): a prompt on a bot with triggers (schedules, webhooks, mail, and the event
// sources), each firing one run with the routine's grant; their history, retries, and the bot's own routines.
export { addressOf, authenticated, emailMatches, mailEvent } from "./email-trigger.ts";
export {
	clientRuns,
	HELD_BOT_POSTS,
	LATE_MS,
	outsideSourceOf,
	ROUTINE_MAX_FAILURES,
	ROUTINE_RETRY_MS,
	routineInput,
	routineMatches,
	type RoutineRunSpec,
	startedByOf,
	takeEvent,
	TRIGGERS_PER_MINUTE,
} from "./fire.ts";
export { missedSince, nextFire, parseCron } from "./schedule.ts";
export {
	END_DATE_PASSED,
	endedOn,
	nextRunBefore,
	HANDOVER,
	HANDOVER_AT,
	HANDOVER_MS,
	CALENDAR_SPAN_MS,
	routineCalendar,
	nextScheduledAt,
	RoutineConflict,
	routineDeadline,
	type RoutineInput,
	routineNow,
	type RoutineRun,
	RoutineStore,
	setRoutineClock,
} from "./store.ts";
export { FEED_DAYS, feedAccount, type FeedState, feedState, mintFeed, routineFeed, stopFeed } from "./feed.ts";
export { myRoutinesTool, type RoutineRunHere, type RoutineToolContext } from "./tool.ts";
export { FAIL_REASON_MAX, runVerdict, type RunVerdict, setRunVerdict, takeRunVerdict } from "./verdict.ts";
export { asOutsideText, indexRoutine, routeKeys, routesFor, type TriggerEvent, type TriggerMatch } from "./triggers.ts";
export {
	DELIVERY_HEADERS,
	EVENT_HEADERS,
	filterPath,
	mintWebhook,
	webhookEvent,
	webhookEventOf,
	webhookMatches,
	webhookSkip,
	withoutBodyValues,
} from "./webhook.ts";
export { type AppDelivery, appDelivery, appEventMatches, connectionOwner, readableEvent } from "./app-events.ts";
export { eventName, type GithubDelivery, githubDelivery, githubMatches, recordInstallation } from "./github.ts";
export { slackDescribe, slackEvent, slackMatches } from "./slack-trigger.ts";
