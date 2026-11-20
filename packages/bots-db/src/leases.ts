// Copyright 2026 Elie Steinbock and contributors
// Modifications copyright 2026 KnightCode contributors
//
// Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except in compliance with
// the License. You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software distributed under the License is distributed on
// an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the License for the
// specific language governing permissions and limitations under the License.

// Leases: work that one process at a time may do (a bot's run, a computer's start) holds a lease on its key. The
// lease is a row with an expiry and a fence; it is renewed while the work runs and released when it settles, and a
// holder that dies leaves it to lapse. This replaces the single instance a Durable Object gave its id.
import type pg from "pg";

/** What the lease statements run on: a pool for `withLease`, a transaction's own client for `assertLeaseHeld`. */
export type LeaseQueries = Pick<pg.Pool | pg.PoolClient, "query">;

/** The lease the work runs under. */
export interface HeldLease {
	readonly key: string;
	/** Higher than every earlier holder's of the key; pass the lease to `assertLeaseHeld` to guard a write. */
	readonly fence: number;
	/** Aborts once the lease is lost, a renewal cannot land in time, or the caller's signal aborts. */
	readonly signal: AbortSignal;
}

export interface LeaseOptions {
	/** How long the lease outlives its last renewal. It is renewed every fifth of this. */
	ttlMs: number;
	signal?: AbortSignal;
}

/** Another process holds the key now. */
export class LeaseHeldError extends Error {
	override readonly name = "LeaseHeldError";
	readonly key: string;

	constructor(key: string) {
		super(`Another process holds the lease on ${key}`);
		this.key = key;
	}
}

/** The lease lapsed or moved to another holder while the work ran. */
export class LeaseLostError extends Error {
	override readonly name = "LeaseLostError";
	readonly key: string;

	constructor(key: string, options?: { cause?: unknown }) {
		super(`Lost the lease on ${key}`, options);
		this.key = key;
	}
}

/**
 * Runs `work` while this process alone holds `key`, or throws `LeaseHeldError` at once. The lease is renewed while
 * the work runs; once it is lost or the caller's signal aborts, `lease.signal` aborts and this rejects with its
 * reason without waiting for the work. The lease is released when the work settles, so the next holder can start
 * at once; work that never settles leaves it to lapse after `ttlMs`.
 */
export async function withLease<T>(
	db: LeaseQueries,
	key: string,
	options: LeaseOptions,
	work: (lease: HeldLease) => Promise<T>,
): Promise<T> {
	options.signal?.throwIfAborted();
	// The database set the expiry somewhere between sending the take and its answer, so the lease is only known to
	// last from when the take was sent.
	let takenAt = Date.now();
	const fence = await takeLease(db, key, options.ttlMs);
	if (fence === undefined) throw new LeaseHeldError(key);
	if (options.signal?.aborted) {
		await releaseQuietly(db, key, fence);
		throw options.signal.reason;
	}
	// A slow answer leaves too little of the lease to rely on: renewing proves it is still held and counts from now.
	if (Date.now() - takenAt > options.ttlMs / 5) {
		const confirmedAt = Date.now();
		const confirmed = await renewLease(db, key, fence, options.ttlMs).catch(async (error: unknown) => {
			await releaseQuietly(db, key, fence);
			throw error;
		});
		if (!confirmed) throw new LeaseLostError(key);
		takenAt = confirmedAt;
	}
	const lost = new AbortController();
	const stopRenewing = new AbortController();
	const signal = options.signal ? AbortSignal.any([options.signal, lost.signal]) : lost.signal;
	const renewing = keepRenewed(db, key, fence, options.ttlMs, takenAt, lost, stopRenewing.signal);
	const running = Promise.resolve().then(() => work({ key, fence, signal }));
	let settled = false;
	const released = running
		.then(
			() => undefined,
			() => undefined,
		)
		.then(async () => {
			settled = true;
			stopRenewing.abort();
			await renewing;
			await releaseQuietly(db, key, fence);
		});
	try {
		return await raceAbort(running, signal);
	} finally {
		stopRenewing.abort();
		if (settled || !signal.aborted) await released;
	}
}

/**
 * Locks the lease row until the transaction ends, so no other process takes it before the transaction's writes
 * commit. Throws `LeaseLostError` once another holder has it or it lapsed. `tx` is the transaction's own client.
 */
export async function assertLeaseHeld(tx: LeaseQueries, lease: Pick<HeldLease, "key" | "fence">): Promise<void> {
	const { rowCount } = await tx.query(
		"SELECT 1 FROM leases WHERE key = $1 AND fence = $2 AND expires_at > clock_timestamp() FOR SHARE",
		[lease.key, lease.fence],
	);
	if (!rowCount) throw new LeaseLostError(lease.key);
}

async function takeLease(db: LeaseQueries, key: string, ttlMs: number): Promise<number | undefined> {
	const { rows } = await db.query<{ fence: string }>(
		`INSERT INTO leases (key, fence, expires_at)
		VALUES ($1, nextval('leases_fence_seq'), clock_timestamp() + $2::float8 * interval '1 millisecond')
		ON CONFLICT (key) DO UPDATE
			SET fence = EXCLUDED.fence, expires_at = EXCLUDED.expires_at
			WHERE leases.expires_at <= clock_timestamp()
		RETURNING fence`,
		[key, ttlMs],
	);
	return rows[0] && Number(rows[0].fence);
}

async function renewLease(db: LeaseQueries, key: string, fence: number, ttlMs: number): Promise<boolean> {
	const { rowCount } = await db.query(
		`UPDATE leases SET expires_at = clock_timestamp() + $3::float8 * interval '1 millisecond'
		WHERE key = $1 AND fence = $2 AND expires_at > clock_timestamp()`,
		[key, fence, ttlMs],
	);
	return (rowCount ?? 0) > 0;
}

/** Fences come from one sequence, so a released key's next holder still outranks earlier ones. */
async function releaseLease(db: LeaseQueries, key: string, fence: number): Promise<void> {
	await db.query("DELETE FROM leases WHERE key = $1 AND fence = $2", [key, fence]);
}

/** A release that fails leaves the lease to lapse, which is safe; it is logged, never thrown over the work's result. */
async function releaseQuietly(db: LeaseQueries, key: string, fence: number): Promise<void> {
	await releaseLease(db, key, fence).catch((error: unknown) => console.warn(`lease ${key}: release failed`, error));
}

/**
 * Renews until stopped. A renewal that fails is tried again until the lease would lapse; the holder counts it lost a
 * renewal interval before the database would, so it stops before another may start.
 */
async function keepRenewed(
	db: LeaseQueries,
	key: string,
	fence: number,
	ttlMs: number,
	takenAt: number,
	lost: AbortController,
	stop: AbortSignal,
): Promise<void> {
	const everyMs = ttlMs / 5;
	let keptUntil = takenAt + ttlMs - everyMs;
	while (!stop.aborted) {
		await delay(everyMs, stop);
		if (stop.aborted) return;
		const sentAt = Date.now();
		let renewed: boolean | undefined;
		let failure: unknown;
		while (renewed === undefined && !stop.aborted && Date.now() < keptUntil) {
			try {
				renewed = await renewLease(db, key, fence, ttlMs);
			} catch (error) {
				failure = error;
				console.warn(`lease ${key}: renewal failed, trying again`, error);
				await delay(Math.min(1_000, everyMs / 4), stop);
			}
		}
		if (stop.aborted) return;
		if (renewed !== true) {
			lost.abort(new LeaseLostError(key, failure === undefined ? undefined : { cause: failure }));
			return;
		}
		keptUntil = sentAt + ttlMs - everyMs;
	}
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal.aborted) return resolve();
		const done = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal.addEventListener("abort", done, { once: true });
	});
}

/** `promise`, or `signal`'s reason as soon as it aborts. */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) return Promise.reject(signal.reason);
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error: unknown) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}
