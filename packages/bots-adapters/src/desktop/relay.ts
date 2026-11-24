// The desktop relay (node-runtime.md section 7.3): the owner's desktop app holds one socket to one bots-api process,
// and a run on any process reaches it through Postgres. The holder of the socket holds the lease `desktop:<account>`;
// a request is a row plus a signal on `desktop:<account>`; the holder takes it once (the row's state moves to `taken`
// under the holder's fence), runs it on the socket and streams the answer back on `desktop-reply:<request>` in chunks
// under the NOTIFY payload limit. A request whose holder dies is failed and never run again: a command may already
// have run on the owner's PC, and a model request may already be billed.
import { randomUUID } from "node:crypto";
import {
	assertLeaseHeld,
	type Fanout,
	type HeldLease,
	inAccount,
	publish,
	type Signal,
	topics,
} from "@knightcode/bots-db";
import type pg from "pg";

/** What a run asks the desktop for. */
export type DesktopRequest =
	| { kind: "exec"; botId: string; session: string; command: string }
	| { kind: "tunnel"; target: string; request: string };

/** One piece of the answer. `data` chunks arrive in order; `end` or `error` closes it. */
export type ReplyChunk = { seq: number; data: string } | { seq: number; end: true } | { seq: number; error: string };

/** NOTIFY carries at most 8000 bytes; chunks stay below it with room for the envelope. */
export const CHUNK_BYTES = 6_000;

/** The relay's database work, shared by the asking side and the holding side. */
export interface DesktopRelay {
	/**
	 * Asks the desktop of `accountId`, from any process, and returns the answer as it streams. Fails with `DesktopGone`
	 * when no process holds the desktop, or when the holder stops answering mid-request. Never sends a request twice.
	 */
	ask(
		accountId: string,
		request: DesktopRequest,
		options?: { timeoutMs?: number; silenceMs?: number },
	): AsyncIterable<string>;
	/**
	 * The holding side: while `lease` is held, takes the queued requests of `accountId` (now and on each signal) and
	 * answers each with `answer`. Returns a function that stops taking.
	 */
	hold(accountId: string, lease: HeldLease, answer: (request: DesktopRequest) => AsyncIterable<string>): () => void;
}

/** The desktop is not linked, or its holder died: the request did not run, or may have, and is not sent again. */
export class DesktopGone extends Error {
	override readonly name = "DesktopGone";
}

export function createDesktopRelay(pool: pg.Pool, fanout: Fanout): DesktopRelay {
	return {
		async *ask(accountId, request, options = {}) {
			const held = await inAccount(pool, accountId, (db) =>
				db.query("SELECT 1 FROM leases WHERE key = $1 AND expires_at > clock_timestamp()", [topics.desktop(accountId)]),
			);
			if (!held.rowCount) throw new DesktopGone("Your computer is not reachable: the desktop app is not running.");
			const id = randomUUID();
			const queue: ReplyChunk[] = [];
			let wake: (() => void) | undefined;
			const unsubscribe = fanout.subscribe(topics.desktopReply(id), (signal: Signal) => {
				if (signal.detail === undefined) return;
				queue.push(JSON.parse(signal.detail) as ReplyChunk);
				wake?.();
			});
			try {
				await inAccount(pool, accountId, async (db) => {
					await db.query("INSERT INTO desktop_requests (id, account_id, kind, request) VALUES ($1, $2, $3, $4)", [
						id,
						accountId,
						request.kind,
						JSON.stringify(request),
					]);
					await publish(db, { topic: topics.desktop(accountId), detail: id });
				});
				const deadline = Date.now() + (options.timeoutMs ?? 5 * 60_000);
				// Checked at least once a second: a desktop that went away is known within a second, not after a long silence.
				const silenceMs = Math.min(options.silenceMs ?? 15_000, 1_000);
				let next = 0;
				let lastHeard = Date.now();
				while (true) {
					// Chunks can arrive out of order across reconnects; they are applied in seq order.
					queue.sort((a, b) => a.seq - b.seq);
					while (queue[0]?.seq === next) {
						const chunk = queue.shift()!;
						next++;
						lastHeard = Date.now();
						if ("error" in chunk) throw new DesktopGone(chunk.error);
						if ("end" in chunk) return;
						yield chunk.data;
					}
					if (Date.now() > deadline) throw new DesktopGone("Your computer did not answer in time.");
					if (Date.now() - lastHeard > silenceMs) {
						// Silence: has the holder died? If its lease lapsed, the request is failed, never sent again.
						const alive = await inAccount(pool, accountId, (db) =>
							db.query("SELECT 1 FROM leases WHERE key = $1 AND expires_at > clock_timestamp()", [
								topics.desktop(accountId),
							]),
						);
						if (!alive.rowCount) {
							await inAccount(pool, accountId, (db) =>
								db.query(
									"UPDATE desktop_requests SET state = 'failed' WHERE id = $1 AND state IN ('queued', 'taken')",
									[id],
								),
							);
							throw new DesktopGone("Your computer stopped answering. The request was not sent again.");
						}
						lastHeard = Date.now();
					}
					await new Promise<void>((resolve) => {
						wake = resolve;
						setTimeout(resolve, 250);
					});
					wake = undefined;
				}
			} finally {
				unsubscribe();
			}
		},

		hold(accountId, lease, answer) {
			let stopped = false;
			let taking = Promise.resolve();
			const take = () => {
				taking = taking
					.then(async () => {
						while (!stopped && !lease.signal.aborted) {
							const taken = await inAccount(pool, accountId, async (db) => {
								await assertLeaseHeld(db, lease);
								const { rows } = await db.query<{ id: string; request: string }>(
									`UPDATE desktop_requests SET state = 'taken', taken_fence = $2
									 WHERE id = (SELECT id FROM desktop_requests WHERE account_id = $1 AND state = 'queued'
									             ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
									 RETURNING id, request`,
									[accountId, lease.fence],
								);
								return rows[0];
							});
							if (!taken) return;
							void serve(taken.id, JSON.parse(taken.request) as DesktopRequest);
						}
					})
					.catch((error: unknown) => console.error(`desktop relay ${accountId}: taking requests failed`, error));
			};
			const serve = async (id: string, request: DesktopRequest) => {
				let seq = 0;
				const send = (chunk: Omit<ReplyChunk, "seq">) =>
					publish(pool, { topic: topics.desktopReply(id), detail: JSON.stringify({ seq: seq++, ...chunk }) });
				try {
					for await (const piece of answer(request)) {
						for (let at = 0; at < piece.length; at += CHUNK_BYTES)
							await send({ data: piece.slice(at, at + CHUNK_BYTES) });
					}
					await send({ end: true });
					await inAccount(pool, accountId, (db) =>
						db.query("UPDATE desktop_requests SET state = 'done' WHERE id = $1", [id]),
					);
				} catch (error) {
					await send({ error: error instanceof Error ? error.message : String(error) }).catch(() => undefined);
					await inAccount(pool, accountId, (db) =>
						db.query("UPDATE desktop_requests SET state = 'failed' WHERE id = $1", [id]),
					).catch(() => undefined);
				}
			};
			const unsubscribe = fanout.subscribe(topics.desktop(accountId), take);
			const unresync = fanout.onReconnect(take);
			take();
			return () => {
				stopped = true;
				unsubscribe();
				unresync();
			};
		},
	};
}
