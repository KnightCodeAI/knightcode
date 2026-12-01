// Recall.ai: a meeting bot that joins Google Meet, Zoom, Microsoft Teams and Webex calls under the bot's name, says
// it is taking notes, and keeps the call's transcript (RECALL_API_KEY, RECALL_API_URL for the region,
// RECALL_WEBHOOK_SECRET for its signed status webhooks at /hooks/meetings).
import type { MeetingProvider, MeetingStatus } from "@knightcode/bots-core/meetings";

export interface RecallConfig {
	apiKey: string;
	/** The region's API, such as https://us-west-2.recall.ai/api/v1. */
	apiUrl: string;
	/** The webhooks' signing secret (whsec_…). */
	webhookSecret?: string;
}

/** Recall's status codes as a meeting's state. */
const STATUS: Record<string, MeetingStatus> = {
	joining_call: "joining",
	in_waiting_room: "waiting",
	in_call_not_recording: "in_call",
	in_call_recording: "in_call",
	recording_permission_allowed: "in_call",
	call_ended: "ended",
	done: "done",
	fatal: "failed",
	recording_permission_denied: "failed",
};

type Transcript = { participant?: { name?: string | null }; words?: { text: string }[] }[];

export function recall(config: RecallConfig): MeetingProvider & {
	/** A genuine status webhook: the bot it names, its state, and why it failed; undefined when not genuine. */
	verify(input: {
		id: string;
		timestamp: string;
		signature: string;
		raw: string;
	}): Promise<{ providerId: string; status?: MeetingStatus; reason?: string; transcriptReady?: boolean } | undefined>;
} {
	const api = config.apiUrl.replace(/\/$/, "");
	const headers = {
		authorization: `Token ${config.apiKey}`,
		"content-type": "application/json",
		accept: "application/json",
	};
	const call = async (path: string, init: RequestInit = {}) => {
		const response = await fetch(`${api}${path}`, { ...init, headers, signal: AbortSignal.timeout(30_000) });
		if (!response.ok) {
			const detail = ((await response.json().catch(() => ({}))) as { detail?: string; meeting_url?: string[] }).detail;
			throw new Error(`the meeting service answered ${response.status}${detail ? `: ${detail}` : ""}`);
		}
		return response.json() as Promise<Record<string, unknown>>;
	};
	return {
		async join({ url, botName, joinAt, greeting, metadata }) {
			const bot = await call("/bot/", {
				method: "POST",
				body: JSON.stringify({
					meeting_url: url,
					bot_name: botName.slice(0, 100),
					...(joinAt ? { join_at: new Date(joinAt).toISOString() } : {}),
					recording_config: { transcript: { provider: { meeting_captions: {} } } },
					chat: { on_bot_join: { send_to: "everyone", message: greeting.slice(0, 500) } },
					metadata,
				}),
			});
			return { id: String(bot.id) };
		},
		async leave(id) {
			await call(`/bot/${encodeURIComponent(id)}/leave_call/`, { method: "POST" });
		},
		async transcript(id) {
			const bot = (await call(`/bot/${encodeURIComponent(id)}/`)) as {
				recordings?: { media_shortcuts?: { transcript?: { data?: { download_url?: string } } } }[];
			};
			const download = bot.recordings?.[0]?.media_shortcuts?.transcript?.data?.download_url;
			if (!download) return undefined;
			const parts = (await (await fetch(download, { signal: AbortSignal.timeout(60_000) })).json()) as Transcript;
			return parts
				.map(
					(part) => `${part.participant?.name ?? "Someone"}: ${(part.words ?? []).map((word) => word.text).join(" ")}`,
				)
				.filter((line) => !line.endsWith(": "))
				.join("\n");
		},
		async verify(input) {
			const secret = config.webhookSecret;
			if (
				!secret ||
				!input.id ||
				!/^\d+$/.test(input.timestamp) ||
				Math.abs(Date.now() / 1000 - Number(input.timestamp)) > 300
			)
				return undefined;
			const key = await crypto.subtle.importKey(
				"raw",
				Buffer.from(secret.replace(/^whsec_/, ""), "base64"),
				{ name: "HMAC", hash: "SHA-256" },
				false,
				["sign"],
			);
			const expected = Buffer.from(
				await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${input.id}.${input.timestamp}.${input.raw}`)),
			).toString("base64");
			const good = input.signature.split(" ").some((part) => {
				const given = part.replace(/^v1,/, "");
				return given.length === expected.length && Buffer.from(given).equals(Buffer.from(expected));
			});
			if (!good) return undefined;
			const body = JSON.parse(input.raw) as {
				event?: string;
				data?: { bot?: { id?: string }; data?: { code?: string; sub_code?: string | null } };
			};
			const providerId = body.data?.bot?.id;
			if (!providerId) return { providerId: "" };
			const code = body.event?.startsWith("bot.") ? body.event.slice(4) : body.data?.data?.code;
			const status = code ? STATUS[code] : undefined;
			return {
				providerId,
				...(status ? { status } : {}),
				...(status === "failed" && body.data?.data?.sub_code
					? { reason: body.data.data.sub_code.replaceAll("_", " ") }
					: {}),
				...(body.event === "transcript.done" ? { transcriptReady: true } : {}),
			};
		},
	};
}
