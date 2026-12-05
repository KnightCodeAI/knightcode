// The channels topic (spec section 10): chats in Telegram and Slack and mail linked to a user's bot, their messages
// routed to it, and its answers sent back, with charts as pictures.
export { chartSvg, chartText, chartTitle, drawable, extractCharts } from "./chart-svg.ts";
export {
	approvalReply,
	type ChannelCommand,
	channelCommand,
	COMMANDS_HELP,
	memoryText,
	PRIVATE_COMMANDS,
	PRIVATE_IN_ROOM,
	statusText,
	usageText,
} from "./commands.ts";
export {
	type ChannelDelivery,
	type ChannelId,
	type ChannelLink,
	type ChannelOutbound,
	type ChannelSender,
	type ChannelSenders,
	type InboundMessage,
	notSetUp,
	type OutboundImage,
	type StoredLink,
} from "./contract.ts";
export {
	CHAT_APP_HOW,
	CHAT_APPS,
	type ChatAppId,
	type ChatAppMessage,
	type ChatAppRouting,
	chatAddress,
	chatAppMessages,
	isChatApp,
	saveChatAddress,
	toPlainText,
} from "./chat-apps.ts";
export { speakerLine, splitMarkdown, toSlackMrkdwn, toTelegramHtml } from "./format.ts";
export {
	type ChannelRouting,
	type InboundMail,
	linkedText,
	namesABot,
	receiveMail,
	slackChannelPost,
	slackDirect,
	telegramMessages,
} from "./inbound.ts";
export { consumeLinkCode, issueLinkCode, linkFor, noteRouted, setLink, slackInstaller } from "./linking.ts";
export {
	FOLLOW_UP_MS,
	mainBot,
	namedBot,
	pickBot,
	type RouteCandidate,
	routeCandidates,
	routeChat,
	type RouteHow,
	type RouteJudge,
	type RoutePick,
	routerAnswer,
	routerPrompt,
	ROUTER_MIN_CONFIDENCE,
} from "./router.ts";
export {
	channelInputText,
	channelRequestId,
	CHANNEL_TITLES,
	pendingReplies,
	progressLine,
	recordChannelReply,
	replyAdmitted,
	replyAfterCard,
	replyDone,
	chatsWaitingAfterCard,
	waitAfterCard,
	type WaitingReply,
	waitingChats,
	waitingNotice,
} from "./replies.ts";
export {
	channelRules,
	channels,
	deleteChannelLink,
	linkCode,
	linkSlackDms,
	setChannelTitle,
	updateChannelLink,
} from "./settings.ts";
export { hmacHex, sameSignature, slackChannelMessages, slackDirectMessages, verifySlack } from "./slack-events.ts";
