// The save coordinator (spec section 7): one per computer, owning every save. Each save holds a lease with a fencing
// generation; a newer lease fences every older one, so a stale job can never publish. Saves are immutable, numbered
// generations, and a save that fails or is fenced leaves the previous completed one as the truth. On wake the
// snapshot is the fast path only when its generation matches the newest completed save. Copied from the Worker's
// computer/save-coordinator.ts; its edge changed from the computer object's SQLite to `computer_saves` and
// `computer_snapshots` rows, each step one short transaction (an upload is never held inside one) with the saves locked
// while a lease is taken, so two processes never share a generation.
import type { Database, Sql } from "@knightcode/bots-ports";
import type { SnapshotHandle } from "./provider.ts";

export interface Lease {
	generation: number;
	job: string;
}

export interface SaveRecord {
	generation: number;
	job: string;
	state: "leased" | "completed" | "failed" | "fenced";
	completedAt?: number;
}

export class Fenced extends Error {
	constructor(generation: number) {
		super(`save ${generation} was fenced by a newer save`);
		this.name = "Fenced";
	}
}

/** Snapshots expire after 30 days without a restore (the platform's rule); the stored archive is the truth. */
export const SNAPSHOT_TTL_MS = 30 * 86_400_000;

export type RestorePlan =
	{ kind: "snapshot"; handle: SnapshotHandle } | { kind: "archive"; generation: number } | { kind: "fresh" };

type Row = { generation: number; job: string; state: SaveRecord["state"]; completed_at: string | null };

export class SaveCoordinator {
	readonly #database: Database;
	readonly #accountId: string;
	readonly #computer: string;
	readonly #upload: (lease: Lease) => Promise<void>;
	readonly #now: () => number;

	/** `upload` writes the generation's archive (immutable, under its own number) and resolves once it is complete. */
	constructor(
		database: Database,
		accountId: string,
		computer: string,
		upload: (lease: Lease) => Promise<void>,
		now: () => number = Date.now,
	) {
		this.#database = database;
		this.#accountId = accountId;
		this.#computer = computer;
		this.#upload = upload;
		this.#now = now;
	}

	#sql<T>(work: (sql: Sql) => Promise<T>): Promise<T> {
		return this.#database.account(this.#accountId, work);
	}

	/** A new lease, one generation past every earlier one; it fences any save still holding an older lease. */
	acquire(job: string): Promise<Lease> {
		return this.#sql(async (sql) => {
			// Held to the end of the transaction: two leases taken at once get distinct generations.
			await sql.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`computer-saves:${this.#computer}`]);
			const { rows } = await sql.query<{ g: number | null }>(
				"SELECT MAX(generation) AS g FROM computer_saves WHERE computer = $1",
				[this.#computer],
			);
			const generation = (rows[0]?.g ?? 0) + 1;
			await sql.query("UPDATE computer_saves SET state = 'fenced' WHERE computer = $1 AND state = 'leased'", [
				this.#computer,
			]);
			await sql.query(
				"INSERT INTO computer_saves (account_id, computer, generation, job, state) VALUES ($1, $2, $3, $4, 'leased')",
				[this.#accountId, this.#computer, generation, job],
			);
			return { generation, job };
		});
	}

	#holds(sql: Sql, lease: Lease): Promise<boolean> {
		return sql
			.query<Row>("SELECT * FROM computer_saves WHERE computer = $1 AND generation = $2", [
				this.#computer,
				lease.generation,
			])
			.then(({ rows }) => rows[0]?.state === "leased" && rows[0].job === lease.job);
	}

	/** Uploads and publishes `lease`'s generation, or rejects with `Fenced` when a newer lease took over. */
	async save(lease: Lease): Promise<{ generation: number }> {
		if (!(await this.#sql((sql) => this.#holds(sql, lease)))) throw new Fenced(lease.generation);
		try {
			await this.#upload(lease);
		} catch (error) {
			await this.#sql(async (sql) => {
				if (await this.#holds(sql, lease))
					await sql.query("UPDATE computer_saves SET state = 'failed' WHERE computer = $1 AND generation = $2", [
						this.#computer,
						lease.generation,
					]);
			});
			throw error;
		}
		// Checked again after the upload: a lease taken meanwhile wins, and this one never publishes.
		const published = await this.#sql(async (sql) => {
			const { rowCount } = await sql.query(
				"UPDATE computer_saves SET state = 'completed', completed_at = $1 WHERE computer = $2 AND generation = $3 AND state = 'leased' AND job = $4",
				[this.#now(), this.#computer, lease.generation, lease.job],
			);
			return rowCount === 1;
		});
		if (!published) throw new Fenced(lease.generation);
		return { generation: lease.generation };
	}

	async latestCompleted(): Promise<SaveRecord | undefined> {
		const { rows } = await this.#sql((sql) =>
			sql.query<Row>(
				"SELECT * FROM computer_saves WHERE computer = $1 AND state = 'completed' ORDER BY generation DESC LIMIT 1",
				[this.#computer],
			),
		);
		const row = rows[0];
		return (
			row && {
				generation: row.generation,
				job: row.job,
				state: row.state,
				...(row.completed_at !== null ? { completedAt: Number(row.completed_at) } : {}),
			}
		);
	}

	async recordSnapshot(handle: SnapshotHandle): Promise<void> {
		await this.#sql((sql) =>
			sql.query(
				`INSERT INTO computer_snapshots (id, account_id, computer, generation, created_at, used_at) VALUES ($1, $2, $3, $4, $5, $5)
				 ON CONFLICT (id) DO UPDATE SET generation = excluded.generation, created_at = excluded.created_at, used_at = excluded.used_at`,
				[handle.id, this.#accountId, this.#computer, handle.generation, handle.createdAt],
			),
		);
	}

	/** Restore from the snapshot only when it is of the newest completed save and unexpired; else that save's archive. */
	async restorePlan(): Promise<RestorePlan> {
		const latest = await this.latestCompleted();
		if (!latest) return { kind: "fresh" };
		return this.#sql(async (sql) => {
			const { rows } = await sql.query<{ id: string; generation: number; created_at: string; used_at: string }>(
				"SELECT * FROM computer_snapshots WHERE computer = $1 AND generation = $2 ORDER BY created_at DESC LIMIT 1",
				[this.#computer, latest.generation],
			);
			const snapshot = rows[0];
			if (snapshot && this.#now() - Number(snapshot.used_at) < SNAPSHOT_TTL_MS) {
				await sql.query("UPDATE computer_snapshots SET used_at = $1 WHERE id = $2", [this.#now(), snapshot.id]);
				return {
					kind: "snapshot",
					handle: { id: snapshot.id, generation: snapshot.generation, createdAt: Number(snapshot.created_at) },
				};
			}
			return { kind: "archive", generation: latest.generation };
		});
	}
}
