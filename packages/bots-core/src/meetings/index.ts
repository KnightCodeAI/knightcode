// The meetings topic: calls a bot joins as a note-taker, recordings it transcribes, and its meetings tool.
export {
	botMeetings,
	type Meeting,
	MEETING_URL,
	meetingById,
	meetingByProvider,
	meetingNotesPrompt,
	type MeetingProvider,
	type MeetingStatus,
	recordMeeting,
	updateMeeting,
} from "./meetings.ts";
export { meetingsTool, type MeetingsToolContext } from "./tool.ts";
