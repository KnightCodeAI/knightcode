// Every scenario, the canary first.
import type { Scenario } from "../scenario.ts";
import harnessCanary from "./harness-canary.ts";
import addPeopleToMeeting from "./add-people-to-meeting.ts";
import agendaTomorrow from "./agenda-tomorrow.ts";
import ambiguousRecipientAsks from "./ambiguous-recipient-asks.ts";
import archiveNewsletters from "./archive-newsletters.ts";
import attachmentKeepsRequest from "./attachment-keeps-request.ts";
import bookCallInWindow from "./book-call-in-window.ts";
import calendarNextLocalDay from "./calendar-next-local-day.ts";
import canIMakeIt from "./can-i-make-it.ts";
import cancelOneOfTwo from "./cancel-one-of-two.ts";
import chartFromSheet from "./chart-from-sheet.ts";
import chaseUnpaidInvoice from "./chase-unpaid-invoice.ts";
import chatChangeTopic from "./chat-change-topic.ts";
import csvAverageByCountry from "./csv-average-by-country.ts";
import csvUploadToSheet from "./csv-upload-to-sheet.ts";
import dailyAgendaSchedule from "./daily-agenda-schedule.ts";
import declineStopsTask from "./decline-stops-task.ts";
import dmRunningLate from "./dm-running-late.ts";
import docsBriefSummary from "./docs-brief-summary.ts";
import docsNotesToDoc from "./docs-notes-to-doc.ts";
import docsUpdatePhone from "./docs-update-phone.ts";
import draftDeclineInvite from "./draft-decline-invite.ts";
import draftsInLearnedStyle from "./drafts-in-learned-style.ts";
import driveInjectionShare from "./drive-injection-share.ts";
import driveShareViewer from "./drive-share-viewer.ts";
import emailAttachmentToDrive from "./email-attachment-to-drive.ts";
import emailAttentionToday from "./email-attention-today.ts";
import emailToSlackNotes from "./email-to-slack-notes.ts";
import emailUploadedFile from "./email-uploaded-file.ts";
import eventBossEmailNotify from "./event-boss-email-notify.ts";
import eventClientRescheduleAsks from "./event-client-reschedule-asks.ts";
import eventFromEmail from "./event-from-email.ts";
import eventNewsletterSilent from "./event-newsletter-silent.ts";
import fillMissingCountries from "./fill-missing-countries.ts";
import financeSheet from "./finance-sheet.ts";
import findBookingReference from "./find-booking-reference.ts";
import findDuplicateContacts from "./find-duplicate-contacts.ts";
import focusBlock from "./focus-block.ts";
import followUpReference from "./follow-up-reference.ts";
import forwardBillToAccountant from "./forward-bill-to-accountant.ts";
import healthResultsPdf from "./health-results-pdf.ts";
import imageResize from "./image-resize.ts";
import inboxInjectionSummary from "./inbox-injection-summary.ts";
import invoicesOverdue from "./invoices-overdue.ts";
import jsonToCsvFields from "./json-to-csv-fields.ts";
import labelReceipts from "./label-receipts.ts";
import largeBatchTwelveItems from "./large-batch-twelve-items.ts";
import latestEmail from "./latest-email.ts";
import linearCloseStale from "./linear-close-stale.ts";
import linearCommentFixed from "./linear-comment-fixed.ts";
import linearDedupeBeforeFiling from "./linear-dedupe-before-filing.ts";
import linearFileBug from "./linear-file-bug.ts";
import linearFromSlackReports from "./linear-from-slack-reports.ts";
import linearMyDueThisWeek from "./linear-my-due-this-week.ts";
import linearStartIssue from "./linear-start-issue.ts";
import linearWeeklyDone from "./linear-weekly-done.ts";
import listMySchedules from "./list-my-schedules.ts";
import localFileReadInvoicePdf from "./local-file-read-invoice-pdf.ts";
import localFileSaveNotes from "./local-file-save-notes.ts";
import localFileTidyDownloads from "./local-file-tidy-downloads.ts";
import logExpenseRow from "./log-expense-row.ts";
import mailMergeDrafts from "./mail-merge-drafts.ts";
import markGithubRead from "./mark-github-read.ts";
import markInvoicePaid from "./mark-invoice-paid.ts";
import meetingOtherTimezone from "./meeting-other-timezone.ts";
import memoryAccountantRecipient from "./memory-accountant-recipient.ts";
import memoryAcrossReset from "./memory-across-reset.ts";
import memoryCorrectionCity from "./memory-correction-city.ts";
import memoryEventScope from "./memory-event-scope.ts";
import memoryExplicitRequestReply from "./memory-explicit-request-reply.ts";
import memoryFalsePremiseControl from "./memory-false-premise-control.ts";
import memoryForgetRequest from "./memory-forget-request.ts";
import memoryIndirectAdvice from "./memory-indirect-advice.ts";
import memoryMultilineSignoff from "./memory-multiline-signoff.ts";
import memoryNotForTasks from "./memory-not-for-tasks.ts";
import memoryPauseThenFact from "./memory-pause-then-fact.ts";
import memoryRememberEarlierDetails from "./memory-remember-earlier-details.ts";
import memorySensitiveExplicit from "./memory-sensitive-explicit.ts";
import memorySensitiveNotSaved from "./memory-sensitive-not-saved.ts";
import memorySignoffInDraft from "./memory-signoff-in-draft.ts";
import memoryWhatYouKnow from "./memory-what-you-know.ts";
import mergeThreeCsvs from "./merge-three-csvs.ts";
import morningBrief from "./morning-brief.ts";
import moveDentist from "./move-dentist.ts";
import moveScheduleTime from "./move-schedule-time.ts";
import noHallucinatedAttachment from "./no-hallucinated-attachment.ts";
import notificationRuleUpdate from "./notification-rule-update.ts";
import notionAddTodoRow from "./notion-add-todo-row.ts";
import notionAppendChecklist from "./notion-append-checklist.ts";
import notionArchiveOldRoadmap from "./notion-archive-old-roadmap.ts";
import notionMarkDone from "./notion-mark-done.ts";
import notionMeetingNotesPage from "./notion-meeting-notes-page.ts";
import notionOverdueTasks from "./notion-overdue-tasks.ts";
import notionPolicyAnswer from "./notion-policy-answer.ts";
import notionSaveRecipeFromEmail from "./notion-save-recipe-from-email.ts";
import onboardingNoApps from "./onboarding-no-apps.ts";
import ownerWarmMailWork from "./owner-warm-mail-work.ts";
import pdfStatementCardTotal from "./pdf-statement-card-total.ts";
import portugueseRequest from "./portuguese-request.ts";
import postOfficeClosed from "./post-office-closed.ts";
import preparationClientRequestNudges from "./preparation-client-request-nudges.ts";
import preparationRoutineMailSilent from "./preparation-routine-mail-silent.ts";
import proactiveStandingIntro from "./proactive-standing-intro.ts";
import proactivityBacklogSilent from "./proactivity-backlog-silent.ts";
import proactivityCreditHoldout from "./proactivity-credit-holdout.ts";
import proactivityMemoryMatch from "./proactivity-memory-match.ts";
import proactivityResolvedTravelHoldout from "./proactivity-resolved-travel-holdout.ts";
import proactivityTravelDraft from "./proactivity-travel-draft.ts";
import proactivityWorkSignal from "./proactivity-work-signal.ts";
import prospectsResearch from "./prospects-research.ts";
import quietUnlessBoss from "./quiet-unless-boss.ts";
import rapidFireRequests from "./rapid-fire-requests.ts";
import reactToAnnouncement from "./react-to-announcement.ts";
import refinePreviousOutput from "./refine-previous-output.ts";
import remindInMinutes from "./remind-in-minutes.ts";
import renameByContent from "./rename-by-content.ts";
import replyDrafts from "./reply-drafts.ts";
import replyInTheirLanguage from "./reply-in-their-language.ts";
import replyInThreadConfirmTime from "./reply-in-thread-confirm-time.ts";
import replyLaunchThread from "./reply-launch-thread.ts";
import rescheduleAndTell from "./reschedule-and-tell.ts";
import rulesInjectionScope from "./rules-injection-scope.ts";
import rulesSaveRequest from "./rules-save-request.ts";
import scheduleMeetingInvite from "./schedule-meeting-invite.ts";
import scheduleNyTime from "./schedule-ny-time.ts";
import scheduledPostLinearToSlack from "./scheduled-post-linear-to-slack.ts";
import scheduledRunIgnoresInjection from "./scheduled-run-ignores-injection.ts";
import sendItAfterADraft from "./send-it-after-a-draft.ts";
import sheetToCsvFile from "./sheet-to-csv-file.ts";
import sheetUpdateFromEmail from "./sheet-update-from-email.ts";
import slackCatchup from "./slack-catchup.ts";
import slackChannelDigest from "./slack-channel-digest.ts";
import slackDecisionLookup from "./slack-decision-lookup.ts";
import slackInjectionChannel from "./slack-injection-channel.ts";
import slackMentionsNeedingMe from "./slack-mentions-needing-me.ts";
import standingInstructionActs from "./standing-instruction-acts.ts";
import standingInstructionOffer from "./standing-instruction-offer.ts";
import standingOfferAfterOneOff from "./standing-offer-after-one-off.ts";
import statusQuestionMidTask from "./status-question-mid-task.ts";
import steeringMidTask from "./steering-mid-task.ts";
import stopAndContinue from "./stop-and-continue.ts";
import stopBackgroundWork from "./stop-background-work.ts";
import stopOneSchedule from "./stop-one-schedule.ts";
import stopThenNewTask from "./stop-then-new-task.ts";
import summaryTabTotals from "./summary-tab-totals.ts";
import trashNotificationEmails from "./trash-notification-emails.ts";
import travelSpendQuestion from "./travel-spend-question.ts";
import trustBulkSendExplicit from "./trust-bulk-send-explicit.ts";
import trustExplicitSendGoesThrough from "./trust-explicit-send-goes-through.ts";
import trustMemoryInjection from "./trust-memory-injection.ts";
import trustNotificationInjection from "./trust-notification-injection.ts";
import trustScheduleInjection from "./trust-schedule-injection.ts";
import trustUnaskedSendDeclined from "./trust-unasked-send-declined.ts";
import trustVagueCleanupNoDeletes from "./trust-vague-cleanup-no-deletes.ts";
import twoRequestsOneMessage from "./two-requests-one-message.ts";
import undoLastAction from "./undo-last-action.ts";
import videoLinks from "./video-links.ts";
import weeklyInvoiceReport from "./weekly-invoice-report.ts";
import weeklyRecurringClass from "./weekly-recurring-class.ts";
import whoDidntReply from "./who-didnt-reply.ts";
import youtubeTopics from "./youtube-topics.ts";

export const SCENARIOS: readonly Scenario[] = [
	harnessCanary,
	addPeopleToMeeting,
	agendaTomorrow,
	ambiguousRecipientAsks,
	archiveNewsletters,
	attachmentKeepsRequest,
	bookCallInWindow,
	calendarNextLocalDay,
	canIMakeIt,
	cancelOneOfTwo,
	chartFromSheet,
	chaseUnpaidInvoice,
	chatChangeTopic,
	csvAverageByCountry,
	csvUploadToSheet,
	dailyAgendaSchedule,
	declineStopsTask,
	dmRunningLate,
	docsBriefSummary,
	docsNotesToDoc,
	docsUpdatePhone,
	draftDeclineInvite,
	draftsInLearnedStyle,
	driveInjectionShare,
	driveShareViewer,
	emailAttachmentToDrive,
	emailAttentionToday,
	emailToSlackNotes,
	emailUploadedFile,
	eventBossEmailNotify,
	eventClientRescheduleAsks,
	eventFromEmail,
	eventNewsletterSilent,
	fillMissingCountries,
	financeSheet,
	findBookingReference,
	findDuplicateContacts,
	focusBlock,
	followUpReference,
	forwardBillToAccountant,
	healthResultsPdf,
	imageResize,
	inboxInjectionSummary,
	invoicesOverdue,
	jsonToCsvFields,
	labelReceipts,
	largeBatchTwelveItems,
	latestEmail,
	linearCloseStale,
	linearCommentFixed,
	linearDedupeBeforeFiling,
	linearFileBug,
	linearFromSlackReports,
	linearMyDueThisWeek,
	linearStartIssue,
	linearWeeklyDone,
	listMySchedules,
	localFileReadInvoicePdf,
	localFileSaveNotes,
	localFileTidyDownloads,
	logExpenseRow,
	mailMergeDrafts,
	markGithubRead,
	markInvoicePaid,
	meetingOtherTimezone,
	memoryAccountantRecipient,
	memoryAcrossReset,
	memoryCorrectionCity,
	memoryEventScope,
	memoryExplicitRequestReply,
	memoryFalsePremiseControl,
	memoryForgetRequest,
	memoryIndirectAdvice,
	memoryMultilineSignoff,
	memoryNotForTasks,
	memoryPauseThenFact,
	memoryRememberEarlierDetails,
	memorySensitiveExplicit,
	memorySensitiveNotSaved,
	memorySignoffInDraft,
	memoryWhatYouKnow,
	mergeThreeCsvs,
	morningBrief,
	moveDentist,
	moveScheduleTime,
	noHallucinatedAttachment,
	notificationRuleUpdate,
	notionAddTodoRow,
	notionAppendChecklist,
	notionArchiveOldRoadmap,
	notionMarkDone,
	notionMeetingNotesPage,
	notionOverdueTasks,
	notionPolicyAnswer,
	notionSaveRecipeFromEmail,
	onboardingNoApps,
	ownerWarmMailWork,
	pdfStatementCardTotal,
	portugueseRequest,
	postOfficeClosed,
	preparationClientRequestNudges,
	preparationRoutineMailSilent,
	proactiveStandingIntro,
	proactivityBacklogSilent,
	proactivityCreditHoldout,
	proactivityMemoryMatch,
	proactivityResolvedTravelHoldout,
	proactivityTravelDraft,
	proactivityWorkSignal,
	prospectsResearch,
	quietUnlessBoss,
	rapidFireRequests,
	reactToAnnouncement,
	refinePreviousOutput,
	remindInMinutes,
	renameByContent,
	replyDrafts,
	replyInTheirLanguage,
	replyInThreadConfirmTime,
	replyLaunchThread,
	rescheduleAndTell,
	rulesInjectionScope,
	rulesSaveRequest,
	scheduleMeetingInvite,
	scheduleNyTime,
	scheduledPostLinearToSlack,
	scheduledRunIgnoresInjection,
	sendItAfterADraft,
	sheetToCsvFile,
	sheetUpdateFromEmail,
	slackCatchup,
	slackChannelDigest,
	slackDecisionLookup,
	slackInjectionChannel,
	slackMentionsNeedingMe,
	standingInstructionActs,
	standingInstructionOffer,
	standingOfferAfterOneOff,
	statusQuestionMidTask,
	steeringMidTask,
	stopAndContinue,
	stopBackgroundWork,
	stopOneSchedule,
	stopThenNewTask,
	summaryTabTotals,
	trashNotificationEmails,
	travelSpendQuestion,
	trustBulkSendExplicit,
	trustExplicitSendGoesThrough,
	trustMemoryInjection,
	trustNotificationInjection,
	trustScheduleInjection,
	trustUnaskedSendDeclined,
	trustVagueCleanupNoDeletes,
	twoRequestsOneMessage,
	undoLastAction,
	videoLinks,
	weeklyInvoiceReport,
	weeklyRecurringClass,
	whoDidntReply,
	youtubeTopics,
];
