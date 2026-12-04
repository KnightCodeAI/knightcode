// A video of a bot's tab: Chrome's screencast of the page (JPEG frames, sent when the page changes) is written to
// ffmpeg at a steady rate, the latest frame again while nothing changes, as an MP4 any browser plays. It runs on its
// own DevTools session on the tab, apart from the session the bot's steps use, and stops by itself at the time limit or
// when the tab closes; a video that ended by itself is kept until the bot (or the owner) takes it.
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { RUNUSER, run } from "./desktop.ts";

/** Frames a second in the video. */
const FPS = 6;
/** The most a video runs, in seconds. */
export const RECORDING_MAX_SECONDS = 5 * 60;

type Connection = {
	socket: WebSocket;
	send: (method: string, params?: object) => Promise<any>;
	on: (method: string, handler: (params: any) => void) => () => void;
};

type Finished = { path: string; seconds: number; bytes: number; note?: string };

type Recording = {
	connection: Connection;
	ffmpeg: ReturnType<typeof Bun.spawn>;
	path: string;
	startedAt: number;
	frame?: Uint8Array;
	frames: number;
	tick: ReturnType<typeof setInterval>;
	limit: ReturnType<typeof setTimeout>;
	stopping?: Promise<Finished>;
};

const recordings = new Map<string, Recording>();
/** Videos that ended by themselves, not yet taken. */
const finished = new Map<string, Finished>();

export const videosDir = (user: string) => `/home/${user}/Videos`;

const stamp = (at: number) => new Date(at).toISOString().slice(0, 19).replace(/[:T]/g, "-");

/** Whether `user`'s tab is being recorded, and since when. */
export const recordingOf = (user: string) => {
	const recording = recordings.get(user);
	return recording ? { startedAt: recording.startedAt } : undefined;
};

/** Starts recording the tab at `pageUrl` (its DevTools address); `connect` opens a session on it. */
export async function startRecording(
	user: string,
	pageUrl: string,
	connect: (url: string) => Promise<Connection>,
): Promise<{ active: true; startedAt: number; note?: string }> {
	const have = recordings.get(user);
	if (have) return { active: true, startedAt: have.startedAt, note: "it was already recording" };
	const dir = videosDir(user);
	mkdirSync(dir, { recursive: true });
	await run(["chown", `${user}:${user}`, dir]);
	const startedAt = Date.now();
	const path = `${dir}/tab-${stamp(startedAt)}.mp4`;
	// As the bot's user, so the file is its own; even sizes, as H.264 needs; MP4 that starts playing before it loads.
	const ffmpeg = Bun.spawn(
		[
			RUNUSER, "-u", user, "--",
			"ffmpeg", "-hide_banner", "-loglevel", "error",
			"-f", "image2pipe", "-framerate", String(FPS), "-c:v", "mjpeg", "-i", "-",
			"-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
			"-c:v", "libx264", "-preset", "veryfast", "-crf", "28", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
			"-y", path,
		],
		{ stdin: "pipe", stdout: "ignore", stderr: "pipe" },
	);
	const connection = await connect(pageUrl);
	const recording: Recording = {
		connection,
		ffmpeg,
		path,
		startedAt,
		frames: 0,
		tick: setInterval(() => {
			if (!recording.frame) return;
			try {
				(ffmpeg.stdin as import("bun").FileSink).write(recording.frame);
				recording.frames++;
			} catch {}
		}, 1000 / FPS),
		limit: setTimeout(() => void endBy(user, `it stopped by itself after ${RECORDING_MAX_SECONDS / 60} minutes`), RECORDING_MAX_SECONDS * 1000),
	};
	recordings.set(user, recording);
	connection.on("Page.screencastFrame", (params: { data: string; sessionId: number }) => {
		recording.frame = Uint8Array.from(atob(params.data), (c) => c.charCodeAt(0));
		void connection.send("Page.screencastFrameAck", { sessionId: params.sessionId }).catch(() => undefined);
	});
	// The tab closed (or Chrome did): what was recorded is kept.
	connection.socket.addEventListener("close", () => void endBy(user, "the tab closed, so it stopped"));
	await connection.send("Page.enable").catch(() => undefined);
	await connection.send("Page.startScreencast", { format: "jpeg", quality: 70, maxWidth: 1280, maxHeight: 800 });
	return { active: true, startedAt };
}

/** Ends it by itself; the video waits to be taken. */
async function endBy(user: string, note: string): Promise<void> {
	// Not one already stopping (its own stop closes the session too).
	const recording = recordings.get(user);
	if (!recording || recording.stopping) return;
	const done = await stop(user);
	if (done) finished.set(user, { ...done, note });
}

/** Stops `user`'s recording; its video, or undefined when none was running. */
async function stop(user: string): Promise<Finished | undefined> {
	const recording = recordings.get(user);
	if (!recording) return undefined;
	recording.stopping ??= (async () => {
		clearInterval(recording.tick);
		clearTimeout(recording.limit);
		await recording.connection.send("Page.stopScreencast").catch(() => undefined);
		recording.connection.socket.close();
		// A page that never drew (blank the whole time) still gives a video: its one frame.
		const sink = recording.ffmpeg.stdin as import("bun").FileSink;
		if (recording.frames === 0 && recording.frame) sink.write(recording.frame);
		await sink.end();
		const code = await recording.ffmpeg.exited;
		recordings.delete(user);
		if (code !== 0) {
			const said = await new Response(recording.ffmpeg.stderr as ReadableStream).text().catch(() => "");
			console.error(`bridge: ${user}'s recording failed:`, said.slice(0, 1_000));
		}
		let bytes = 0;
		try {
			bytes = statSync(recording.path).size;
		} catch {}
		return { path: recording.path, seconds: Math.round((Date.now() - recording.startedAt) / 1000), bytes };
	})();
	return recording.stopping;
}

/** The largest video sent back with the answer (the most a file shared in the chat may be). */
const INLINE_MAX = 25 * 1024 * 1024;

/**
 * Stops the recording, or takes one that ended by itself: its video (with its bytes, when small enough to post), or a
 * note that there is none.
 */
export async function stopRecording(user: string): Promise<{ active: false; data?: string } & Partial<Finished>> {
	const done = (await stop(user)) ?? finished.get(user);
	finished.delete(user);
	if (!done) return { active: false, note: "Not recording." };
	if (done.bytes === 0) return { active: false, note: "The recording could not be saved." };
	let data: string | undefined;
	try {
		if (done.bytes <= INLINE_MAX) data = readFileSync(done.path).toString("base64");
	} catch {}
	return { active: false, ...done, ...(data ? { data } : {}) };
}

/** Before a save: every recording ends, and its video stays for the bot to take. */
export async function stopAllRecordings(): Promise<void> {
	await Promise.all([...recordings.keys()].map((user) => endBy(user, "it stopped when the computer saved")));
}
