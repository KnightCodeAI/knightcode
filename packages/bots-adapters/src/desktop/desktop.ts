// The owner's own computer from any process (spec section 14): whether the desktop app is linked, a command run on it,
// and an HTTP request over a connection it makes (a local model server). Each goes through the relay to the process
// holding the desktop's socket. Copied from the Worker's user object (desktopOnline, desktopExec, #tunnelFetch).
import {
	type ExecResult,
	HttpResponseReader,
	LOCAL_OFFLINE,
	OFFLINE,
	requestBytes,
} from "@knightcode/bots-core/desktop";
import { inAccount, topics } from "@knightcode/bots-db";
import type pg from "pg";
import { DesktopGone, type DesktopRelay } from "./relay.ts";

/** A model loading into memory can take minutes before its first word. */
const FIRST_ANSWER_MS = 5 * 60_000;

/** Whether the account's desktop app is linked to some process now. */
export async function desktopOnline(pool: pg.Pool, accountId: string): Promise<boolean> {
	const held = await inAccount(pool, accountId, (db) =>
		db.query("SELECT 1 FROM leases WHERE key = $1 AND expires_at > clock_timestamp()", [topics.desktop(accountId)]),
	);
	return (held.rowCount ?? 0) > 0;
}

/** One command on the owner's computer; the desktop asks the owner first when it should. */
export async function desktopExec(
	relay: DesktopRelay,
	accountId: string,
	input: { botId: string; session: string; command: string },
): Promise<ExecResult> {
	try {
		let text = "";
		for await (const piece of relay.ask(accountId, { kind: "exec", ...input }, { timeoutMs: 11 * 60_000 }))
			text += piece;
		return JSON.parse(text) as ExecResult;
	} catch (error) {
		if (error instanceof DesktopGone)
			return { ok: false, error: /not reachable/.test(error.message) ? OFFLINE : error.message };
		throw error;
	}
}

/** One HTTP request over a connection the desktop makes; the answer's body streams as it arrives. */
export async function desktopFetch(
	relay: DesktopRelay,
	accountId: string,
	url: URL,
	init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
): Promise<Response> {
	const request = Buffer.from(requestBytes(url, init)).toString("base64");
	const pieces = relay
		.ask(
			accountId,
			{ kind: "tunnel", target: `${url.hostname}:${url.port || 80}`, request },
			{ timeoutMs: 60 * 60_000, silenceMs: FIRST_ANSWER_MS },
		)
		[Symbol.asyncIterator]();
	let controller!: ReadableStreamDefaultController<Uint8Array>;
	let answer!: (response: Response) => void;
	let fail!: (error: Error) => void;
	const answered = new Promise<Response>((resolve, reject) => ((answer = resolve), (fail = reject)));
	let started = false;
	const body = new ReadableStream<Uint8Array>({
		start: (control) => void (controller = control),
		cancel: () => void pieces.return?.(),
	});
	const reader = new HttpResponseReader({
		head: (status, headers) => {
			started = true;
			for (const name of ["content-length", "transfer-encoding", "connection", "keep-alive"]) headers.delete(name);
			answer(new Response([204, 205, 304].includes(status) ? null : body, { status, headers }));
		},
		body: (bytes) => controller.enqueue(bytes),
		end: () => controller.close(),
		error: (reason) => {
			if (started) controller.error(new Error(reason));
			else fail(new Error(reason));
		},
	});
	// Stopping the run stops the stream, which closes the connection on the owner's computer.
	init.signal?.addEventListener("abort", () => void pieces.return?.(), { once: true });
	void (async () => {
		try {
			while (true) {
				const next = await pieces.next();
				if (next.done) break;
				reader.feed(new Uint8Array(Buffer.from(next.value, "base64")));
			}
			reader.closed("end");
		} catch (error) {
			const message =
				error instanceof DesktopGone && /not reachable/.test(error.message)
					? LOCAL_OFFLINE
					: error instanceof Error
						? error.message
						: String(error);
			// Before any answer the request failed as a whole; after it, the answer was cut short. A desktop that went away
			// stays a DesktopGone, so a caller can tell it from a refusal.
			if (started) reader.closed(message);
			else fail(error instanceof DesktopGone ? new DesktopGone(message) : new Error(message));
		}
	})();
	return answered;
}
