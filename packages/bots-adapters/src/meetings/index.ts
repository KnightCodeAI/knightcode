// Meetings on Node: the meeting-bot service (Recall.ai) a bot's approved `meeting.join` sends into a call, its status
// webhook, which keeps the transcript and wakes the bot to write the notes when the call ends, and transcription of
// recordings with the owner's own AI keys.
import type { WriteAdapter } from "@knightcode/bots-core/actions";
import { SettingsStore } from "@knightcode/bots-core/bots";
import { type FileStore, putFile } from "@knightcode/bots-core/files";
import {
	meetingById,
	meetingByProvider,
	meetingNotesPrompt,
	recordMeeting,
	updateMeeting,
} from "@knightcode/bots-core/meetings";
import type { Database } from "@knightcode/bots-ports";
import { markOutside } from "@knightcode/bots-core/approvals";
import { recall, type RecallConfig } from "../providers/meetings/recall/index.ts";

export { canTranscribe, transcribeFile, type TranscribeConfig } from "./transcribe.ts";

export type MeetingService = ReturnType<typeof recall>;

export interface BotMeetingsConfig {
	/** The meeting-bot service; without it calls cannot be joined. */
	provider?: MeetingService;
	/** Tests: where recordings are transcribed. */
	transcribeUrl?: string;
}

/** The meetings' settings from `env`: RECALL_API_KEY with RECALL_API_URL (the region) and RECALL_WEBHOOK_SECRET. */
export function meetingSettingsFrom(env: Readonly<Record<string, string | undefined>>): BotMeetingsConfig {
	const value = (name: string) => env[name]?.trim() || undefined;
	const key = value("RECALL_API_KEY");
	const config: RecallConfig | undefined = key
		? {
				apiKey: key,
				apiUrl: value("RECALL_API_URL") ?? "https://us-west-2.recall.ai/api/v1",
				...(value("RECALL_WEBHOOK_SECRET") ? { webhookSecret: value("RECALL_WEBHOOK_SECRET")! } : {}),
			}
		: undefined;
	const transcribeUrl = value("TRANSCRIBE_API_URL");
	return { ...(config ? { provider: recall(config) } : {}), ...(transcribeUrl ? { transcribeUrl } : {}) };
}

/**
 * `meeting.join`'s delivery: the meeting is recorded under the action's id first, so a resend finds it; then the
 * note-taker is sent in, named after the bot and saying who it takes notes for.
 */
export function meetingJoinAdapter(
	provider: MeetingService,
	database: Database,
	accountId: string,
	botId: string,
): WriteAdapter {
	return {
		id: "meeting.join",
		kind: "reconcilable",
		check: async (action) =>
			(await database.account(accountId, (sql) => meetingById(sql, action.id)))?.providerId ? "done" : "not_done",
		send: async (action) => {
			const args = action.intent.args as { url: string; title: string; joinAt?: number };
			const name = await database.account(accountId, async (sql) => {
				await recordMeeting(sql, accountId, {
					id: action.id,
					botId,
					url: args.url,
					title: args.title,
					...(args.joinAt ? { joinAt: args.joinAt } : {}),
				});
				return (await new SettingsStore(sql, accountId, botId).read()).name;
			});
			try {
				const joined = await provider.join({
					url: args.url,
					botName: `${name} (notes)`,
					...(args.joinAt ? { joinAt: args.joinAt } : {}),
					greeting: `Hi, I'm ${name}, an AI note-taker. I'm recording this call's transcript to write up notes for the person who invited me. Remove me from the call if you'd rather not.`,
					metadata: { meeting: action.id },
				});
				await database.account(accountId, (sql) => updateMeeting(sql, action.id, { providerId: joined.id }));
				return { ok: true, confirmed: true };
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				await database.account(accountId, (sql) =>
					updateMeeting(sql, action.id, { status: "failed", note: message.slice(0, 300) }),
				);
				return { ok: false, error: message, retryable: false };
			}
		},
	};
}

/**
 * The meeting service's status webhook (already checked): the meeting's state; once the call ended and its transcript
 * is ready, the transcript goes into the bot's files and the bot is woken to write the notes. A transcript is handed
 * over once.
 */
export async function meetingStatus(
	edges: {
		database: Database;
		files: FileStore;
		provider: MeetingService;
		wake(accountId: string, botId: string, note: string, requestId: string): Promise<void>;
	},
	event: {
		providerId: string;
		status?: "joining" | "waiting" | "in_call" | "ended" | "done" | "failed";
		reason?: string;
		transcriptReady?: boolean;
	},
): Promise<void> {
	const meeting = await edges.database.system("meeting: by provider", (sql) =>
		meetingByProvider(sql, event.providerId),
	);
	if (!meeting || meeting.transcriptFile) return;
	const { accountId, botId } = meeting;
	if (event.status && event.status !== "done") {
		await edges.database.account(accountId, (sql) =>
			updateMeeting(sql, meeting.id, { status: event.status!, ...(event.reason ? { note: event.reason } : {}) }),
		);
		if (event.status === "failed")
			await edges.wake(
				accountId,
				botId,
				`You could not take notes in "${meeting.title}": ${event.reason ?? "the meeting service could not join the call"}. Tell the owner in one line.`,
				`meeting-failed:${meeting.id}`,
			);
		if (event.status !== "ended") return;
	}
	const transcript = await edges.provider.transcript(event.providerId).catch(() => undefined);
	if (!transcript) {
		await edges.database.account(accountId, (sql) => updateMeeting(sql, meeting.id, { status: "ended" }));
		return;
	}
	const file = await putFile(
		edges.files,
		accountId,
		{ name: `Transcript - ${meeting.title}.txt`.slice(0, 120), kind: "bot-output", botId, mime: "text/plain" },
		transcript,
	);
	await edges.database.account(accountId, async (sql) => {
		await updateMeeting(sql, meeting.id, { status: "done", transcriptFile: file.id });
		// What people said in the call is outside text for the run it starts.
		await markOutside(sql, accountId, botId, "current-run", "channel");
	});
	await edges.wake(accountId, botId, meetingNotesPrompt(meeting, transcript, file.id), `meeting-notes:${meeting.id}`);
}
