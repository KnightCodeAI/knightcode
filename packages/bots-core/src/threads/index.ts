// A bot's thread: its live view for sockets, the history read back from stored deliveries, the host's entries (cards)
// beside the transcript, the reply and attachment tags that travel inside a user's message, and the checks on replies.
export { historyPage, type FrameText, viewOfFrames } from "./history.ts";
export { addCard, addHostEntry, findCard, hostEntries, hostEntry, patchCard } from "./host-entries.ts";
export {
	botMessageInput,
	cardAnswerNote,
	preparedTaskNote,
	codingResultNote,
	COMPUTER_ALLOWED_NOTE,
	COMPUTER_DENIED_NOTE,
	type Delivery,
	isQuiet,
	LiveView,
	project,
	runningActivity,
	type ViewExtras,
	ROUTINE_NOTE,
	withoutRoomNotes,
} from "./live-view.ts";
export { APPROVAL_WAITING, ASKED_OWNER, askedOwner, guardModelReply, reasoningGuard } from "./model-reply.ts";
export { splitReplyContext, statusOf, withReplyContext, type ReplyContext } from "./reply-context.ts";
export { type Reactions, toggleReaction } from "./reactions.ts";
export { decodeEntities } from "./entities.ts";
export {
	githubTitle,
	isRoutineRunText,
	ROUTINE_RUN_ENTRY,
	type RoutineRunData,
	type RoutineRunShown,
	routineRunShown,
	slackTitle,
} from "./routine-runs.ts";
