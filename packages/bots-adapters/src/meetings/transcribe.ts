// A recording in a bot's files as a transcript, with the owner's own AI provider keys: OpenAI's or Groq's speech to
// text when the owner has either, else an audio-reading model through their OpenRouter key. Files up to 25 MB (the
// speech services' limit). TRANSCRIBE_API_URL points all three at an emulator in tests.
import type { CredentialStore } from "@knightcode/ai";
import { type FileStore, getFile } from "@knightcode/bots-core/files";

const MAX_BYTES = 25 * 1024 * 1024;

/** The audio formats an audio-reading model takes inline. */
const AUDIO_FORMATS: Record<string, string> = {
	"audio/mpeg": "mp3",
	"audio/mp3": "mp3",
	"audio/wav": "wav",
	"audio/x-wav": "wav",
	"audio/wave": "wav",
};

export interface TranscribeConfig {
	files: FileStore;
	credentials(accountId: string): CredentialStore;
	/** Tests: one address for every provider. */
	apiUrl?: string;
}

/** Whether the owner has a provider that can transcribe. */
export async function canTranscribe(config: TranscribeConfig, accountId: string): Promise<boolean> {
	const store = config.credentials(accountId);
	for (const provider of ["openai", "groq", "openrouter"]) if (await keyOf(store, provider)) return true;
	return false;
}

const keyOf = async (store: CredentialStore, provider: string) => {
	const credential = (await store.read(provider).catch(() => undefined)) as { type?: string; key?: string } | undefined;
	return credential?.type === "api_key" && credential.key ? credential.key : undefined;
};

/** OpenRouter's audio-reading model to transcribe with, asked once a day: its cheapest current "flash" one. */
let chosen: { at: number; id: Promise<string> } | undefined;
const FALLBACK_AUDIO_MODEL = "google/gemini-3.8-flash";

function audioModel(base: string): Promise<string> {
	if (chosen && Date.now() - chosen.at < 24 * 60 * 60_000) return chosen.id;
	const id = fetch(`${base}/models`, { signal: AbortSignal.timeout(15_000) })
		.then(async (response) => {
			const models =
				(
					(await response.json()) as {
						data?: { id: string; architecture?: { input_modalities?: string[] }; pricing?: { prompt?: string } }[];
					}
				).data ?? [];
			const fit = models
				.filter(
					(model) =>
						model.architecture?.input_modalities?.includes("audio") &&
						/flash/i.test(model.id) &&
						!/[:~]/.test(model.id),
				)
				// Google's first (they read speech well), then the cheapest.
				.sort(
					(a, b) =>
						Number(b.id.startsWith("google/")) - Number(a.id.startsWith("google/")) ||
						Number(a.pricing?.prompt ?? 1) - Number(b.pricing?.prompt ?? 1),
				);
			return fit[0]?.id ?? FALLBACK_AUDIO_MODEL;
		})
		.catch(() => FALLBACK_AUDIO_MODEL);
	chosen = { at: Date.now(), id };
	return id;
}

export async function transcribeFile(config: TranscribeConfig, accountId: string, fileId: string): Promise<string> {
	const file = await getFile(config.files, accountId, fileId);
	if (!file) throw new Error(`there is no file ${fileId}`);
	const mime = (file.ref.mime ?? "").toLowerCase();
	if (!/^(audio|video)\//.test(mime)) throw new Error(`${file.ref.name} is not an audio or video recording`);
	if (file.body.byteLength > MAX_BYTES)
		throw new Error(`${file.ref.name} is over 25 MB; send a shorter or smaller recording`);
	const store = config.credentials(accountId);
	const speech = async (provider: "openai" | "groq", key: string) => {
		const base =
			config.apiUrl ?? (provider === "openai" ? "https://api.openai.com/v1" : "https://api.groq.com/openai/v1");
		const form = new FormData();
		form.set("file", new Blob([file.body], { type: mime }), file.ref.name);
		form.set("model", provider === "openai" ? "gpt-4o-transcribe" : "whisper-large-v3-turbo");
		form.set("response_format", "json");
		const response = await fetch(`${base}/audio/transcriptions`, {
			method: "POST",
			headers: { authorization: `Bearer ${key}` },
			body: form,
			signal: AbortSignal.timeout(300_000),
		});
		if (!response.ok) throw new Error(`${provider === "openai" ? "OpenAI" : "Groq"} answered ${response.status}`);
		return ((await response.json()) as { text?: string }).text?.trim() ?? "";
	};
	const openai = await keyOf(store, "openai");
	if (openai) return speech("openai", openai);
	const groq = await keyOf(store, "groq");
	if (groq) return speech("groq", groq);
	const openrouter = await keyOf(store, "openrouter");
	if (openrouter) {
		const format = AUDIO_FORMATS[mime];
		if (!format)
			throw new Error(
				"through OpenRouter only MP3 and WAV recordings can be read; convert it, or add an OpenAI or Groq key",
			);
		const response = await fetch(`${config.apiUrl ?? "https://openrouter.ai/api/v1"}/chat/completions`, {
			method: "POST",
			headers: { authorization: `Bearer ${openrouter}`, "content-type": "application/json" },
			body: JSON.stringify({
				model: await audioModel(config.apiUrl ?? "https://openrouter.ai/api/v1"),
				messages: [
					{
						role: "user",
						content: [
							{
								type: "text",
								text: "Transcribe this recording word for word. Start a new line at each change of speaker, as 'Speaker 1:', 'Speaker 2:' (or their names when they say them). Reply with the transcript only.",
							},
							{ type: "input_audio", input_audio: { data: Buffer.from(file.body).toString("base64"), format } },
						],
					},
				],
			}),
			signal: AbortSignal.timeout(300_000),
		});
		if (!response.ok) throw new Error(`OpenRouter answered ${response.status}`);
		const body = (await response.json()) as { choices?: { message?: { content?: string } }[] };
		return body.choices?.[0]?.message?.content?.trim() ?? "";
	}
	throw new Error(
		"none of the owner's AI providers can transcribe audio. Ask them to add an OpenAI, Groq or OpenRouter key in Settings, AI providers",
	);
}
