// The groups topic (spec section 11): group chats and their turns, and messages between the owner's bots.
export { createGroup, deleteGroup, groupEntries, groupOf, listGroups, pageOf, updateGroup } from "./groups.ts";
export {
	type BotMessage,
	type Directory,
	type Intent,
	MAX_HOPS,
	MESSAGE_FILES_MAX,
	MESSAGE_MAX,
	type MessageDeps,
	messageBotTool,
	nextHop,
	type SendResult,
} from "./message-bot.ts";
export {
	addressees,
	type Asker,
	GROUP_EVENT,
	GROUP_TURN_BUDGET,
	type GroupMessage,
	GroupTurns,
	handoffTarget,
	MAX_MEMBERS,
	MIN_MEMBERS,
	splitHandoff,
	type TurnAnswer,
	type TurnOutcome,
	type TurnRequest,
} from "./turns.ts";
