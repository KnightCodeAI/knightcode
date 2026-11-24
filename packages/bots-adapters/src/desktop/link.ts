// The desktop link's socket (spec section 14): the desktop app keeps one outbound WebSocket to a bots-api process and
// authenticates with a "socket" ticket in its first frame. While it is open the process holds the relay's lease
// `desktop:<account>` and runs the requests any process queues (relay.ts): a command, which the desktop decides on
// locally (asking before the first command in a session), or a raw connection it makes (a local model server). The
// session that linked it is checked again every 30 seconds; a revoked one closes the socket. Copied from the Worker's
// desktop/link.ts; its edges changed from the user object's hibernating sockets to the relay's lease and requests.
import { type DesktopFrame, type ExecResult, OFFLINE } from "@knightcode/bots-core/desktop";
import { LeaseHeldError, withLease } from "@knightcode/bots-db";
import { topics } from "@knightcode/bots-db";
import type pg from "pg";
import type { DesktopRelay, DesktopRequest } from "./relay.ts";

/** How long a command may wait, including the owner answering the desktop's question. */
const EXEC_TIMEOUT_MS = 10 * 60_000;
/** How often a linked desktop's session is checked again. */
const SESSION_RECHECK_MS = 30_000;
/** The lease is renewed while the socket is open; another socket waits this long between tries for it. */
const LEASE_MS = 30_000;
const LEASE_RETRY_MS = 2_000;

export interface DesktopLinkDeps {
	pool: pg.Pool;
	relay: DesktopRelay;
	/** The principal a "socket" ticket names, if it is genuine and unused. */
	verifyTicket(ticket: string): Promise<{ accountId: string; sessionId?: string } | undefined>;
	/** Whether the session is still live. */
	sessionLive(accountId: string, sessionId: string): Promise<boolean>;
	/** How often the session is checked again; 30 seconds unless a test says otherwise. */
	sessionRecheckMs?: number;
}

/** The app's side of one socket: send a frame, close it. */
export interface DesktopSocket {
	send(text: string): void;
	close(code: number, reason: string): void;
}

/** One desktop socket for the account in the URL: its frames in, its close. */
export function desktopLink(
	deps: DesktopLinkDeps,
	accountId: string,
	socket: DesktopSocket,
): { message(text: string): Promise<void>; closed(): void } {
	let linked: { sessionId?: string; checkedAt: number } | undefined;
	let open = true;
	const pending = new Map<string, (result: ExecResult) => void>();
	const tunnels = new Map<string, { data(base64: string): void; closed(reason?: string): void }>();
	let stopHolding: (() => void) | undefined;

	const close = (code: number, reason: string) => {
		if (!open) return;
		open = false;
		socket.close(code, reason);
		ended();
	};
	const ended = () => {
		open = false;
		stopHolding?.();
		for (const settle of pending.values()) settle({ ok: false, error: OFFLINE });
		pending.clear();
		for (const tunnel of tunnels.values()) tunnel.closed("offline");
		tunnels.clear();
	};
	/** A revoked or expired session closes the socket: the desktop stops receiving commands at once. */
	const stillSignedIn = async () => {
		if (!linked) return false;
		if (Date.now() - linked.checkedAt < (deps.sessionRecheckMs ?? SESSION_RECHECK_MS)) return true;
		if (linked.sessionId && (await deps.sessionLive(accountId, linked.sessionId))) {
			linked.checkedAt = Date.now();
			return true;
		}
		close(4401, "session ended");
		return false;
	};
	const answer = (request: DesktopRequest): AsyncIterable<string> =>
		request.kind === "exec" ? execOnDesktop(request) : tunnelThroughDesktop(request);
	/** Until its lease is let go the relay may still hand over a request; once the socket is gone it fails at once. */
	const gone = () => {
		if (!open) throw new Error(OFFLINE);
	};

	async function* execOnDesktop(request: Extract<DesktopRequest, { kind: "exec" }>): AsyncIterable<string> {
		gone();
		if (!(await stillSignedIn())) throw new Error(OFFLINE);
		const id = crypto.randomUUID();
		const result = await new Promise<ExecResult>((resolve) => {
			const timer = setTimeout(() => {
				pending.delete(id);
				resolve({ ok: false, error: "The owner's computer did not answer in time." });
			}, EXEC_TIMEOUT_MS);
			pending.set(id, (settled) => {
				clearTimeout(timer);
				resolve(settled);
			});
			socket.send(
				JSON.stringify({
					kind: "exec",
					id,
					botId: request.botId,
					session: request.session,
					command: request.command,
				} satisfies DesktopFrame),
			);
		});
		yield JSON.stringify(result);
	}

	/** A raw connection the desktop makes: the request's bytes go down, the answer's come back as base64 pieces. */
	async function* tunnelThroughDesktop(request: Extract<DesktopRequest, { kind: "tunnel" }>): AsyncIterable<string> {
		gone();
		if (!(await stillSignedIn())) throw new Error(OFFLINE);
		const [host, port] = splitTarget(request.target);
		const id = crypto.randomUUID();
		const pieces: string[] = [];
		// How the connection ended ("end", or why it did not), once it has.
		const state: { done?: string } = {};
		let wake: (() => void) | undefined;
		tunnels.set(id, {
			data: (base64) => {
				pieces.push(base64);
				wake?.();
			},
			closed: (reason) => {
				state.done = reason ?? "end";
				wake?.();
			},
		});
		socket.send(JSON.stringify({ kind: "proxy-open", id, host, port } satisfies DesktopFrame));
		socket.send(JSON.stringify({ kind: "proxy-data", id, data: request.request } satisfies DesktopFrame));
		try {
			while (true) {
				while (pieces.length > 0) yield pieces.shift()!;
				if (state.done !== undefined) {
					if (state.done !== "end")
						throw new Error(
							state.done.startsWith("refused") ? "the desktop app would not connect to that address" : state.done,
						);
					return;
				}
				await new Promise<void>((resolve) => (wake = resolve));
			}
		} finally {
			if (tunnels.delete(id)) socket.send(JSON.stringify({ kind: "proxy-close", id } satisfies DesktopFrame));
		}
	}

	/** Holds the relay's lease while the socket is open; a socket another process holds it for waits its turn. */
	const hold = async () => {
		while (open) {
			try {
				await withLease(deps.pool, topics.desktop(accountId), { ttlMs: LEASE_MS }, async (lease) => {
					stopHolding = deps.relay.hold(accountId, lease, answer);
					await new Promise<void>((resolve) => {
						const done = () => resolve();
						lease.signal.addEventListener("abort", done, { once: true });
						const check = setInterval(() => {
							if (!open) {
								clearInterval(check);
								done();
							}
						}, 500);
					});
					stopHolding?.();
				});
			} catch (error) {
				if (!(error instanceof LeaseHeldError)) console.error(`desktop ${accountId}: holding the link`, error);
			}
			if (open) await new Promise((resolve) => setTimeout(resolve, LEASE_RETRY_MS));
		}
	};

	return {
		message: async (text) => {
			let frame: DesktopFrame;
			try {
				frame = JSON.parse(text) as DesktopFrame;
			} catch {
				return close(4400, "bad frame");
			}
			if (!linked) {
				const principal = frame.kind === "auth" ? await deps.verifyTicket(frame.ticket) : undefined;
				if (!principal || principal.accountId !== accountId) return close(4401, "unauthorized");
				linked = { ...(principal.sessionId ? { sessionId: principal.sessionId } : {}), checkedAt: Date.now() };
				void hold();
				return;
			}
			if (!(await stillSignedIn())) return;
			if (frame.kind === "proxy-data") return tunnels.get(frame.id)?.data(frame.data);
			if (frame.kind === "proxy-close") {
				const tunnel = tunnels.get(frame.id);
				tunnels.delete(frame.id);
				return tunnel?.closed(frame.reason);
			}
			if (frame.kind !== "exec-result") return;
			const settle = pending.get(frame.id);
			if (!settle) return;
			pending.delete(frame.id);
			if (frame.refused) settle({ ok: false, error: "The owner declined this command on their computer." });
			else if (frame.error) settle({ ok: false, error: frame.error });
			else settle({ ok: true, output: frame.output ?? "", exitCode: frame.exitCode ?? 0 });
		},
		closed: ended,
	};
}

function splitTarget(target: string): [string, number] {
	const at = target.lastIndexOf(":");
	return [target.slice(0, at).replace(/^\[|\]$/g, ""), Number(target.slice(at + 1))];
}
