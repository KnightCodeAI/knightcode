// A bot's coding runs, in its own SQLite: which card shows each, the lease that keeps the computer awake for it, and
// where it got to. A run is live from start until it opens a pull request, finds nothing to change, fails or is stopped.
import type { HostWrite } from "../bot/host-sql.ts";

export type RunState = "starting" | "running" | "opened" | "no_changes" | "failed" | "stopped";

export interface CodingRun {
	id: string;
	cardId: string;
	repo: string;
	base: string;
	branch: string;
	task: string;
	provider: string;
	/** The pull request's title, when the bot gave one. */
	title?: string;
	leaseId?: string;
	state: RunState;
	startedAt: number;
}

/** A run is stopped after this long, whatever it is doing. */
export const RUN_LIMIT_MS = 2 * 60 * 60_000;
export const LIVE: RunState[] = ["starting", "running"];

export function createCodingRunsTable(sql: SqlStorage): void {
	sql.exec(`CREATE TABLE IF NOT EXISTS coding_runs (
		id TEXT PRIMARY KEY,
		card_id TEXT NOT NULL,
		repo TEXT NOT NULL,
		base TEXT NOT NULL,
		branch TEXT NOT NULL,
		task TEXT NOT NULL,
		provider TEXT NOT NULL,
		title TEXT,
		lease_id TEXT,
		state TEXT NOT NULL,
		started_at INTEGER NOT NULL
	)`);
	// Added later.
	if (!sql.exec<{ name: string }>("PRAGMA table_info(coding_runs)").toArray().some((column) => column.name === "title")) sql.exec("ALTER TABLE coding_runs ADD COLUMN title TEXT");
}

type Row = { id: string; card_id: string; repo: string; base: string; branch: string; task: string; provider: string; title: string | null; lease_id: string | null; state: RunState; started_at: number };

const toRun = (row: Row): CodingRun => ({
	id: row.id,
	cardId: row.card_id,
	repo: row.repo,
	base: row.base,
	branch: row.branch,
	task: row.task,
	provider: row.provider,
	...(row.title ? { title: row.title } : {}),
	...(row.lease_id ? { leaseId: row.lease_id } : {}),
	state: row.state,
	startedAt: row.started_at,
});

export function codingRun(sql: SqlStorage, id: string): CodingRun | undefined {
	const row = sql.exec<Row>("SELECT * FROM coding_runs WHERE id = ?", id).toArray()[0];
	return row ? toRun(row) : undefined;
}

/** Every run, newest first (Activity). */
export function allCodingRuns(sql: SqlStorage): CodingRun[] {
	return sql.exec<Row>("SELECT * FROM coding_runs ORDER BY started_at DESC LIMIT 200").toArray().map(toRun);
}

export function liveCodingRuns(sql: SqlStorage): CodingRun[] {
	return sql.exec<Row>("SELECT * FROM coding_runs WHERE state IN ('starting', 'running') ORDER BY started_at").toArray().map(toRun);
}

export function insertCodingRun(write: HostWrite, run: CodingRun): Promise<void> {
	return write(
		(sql) =>
			void sql.exec(
				"INSERT INTO coding_runs (id, card_id, repo, base, branch, task, provider, title, lease_id, state, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				run.id,
				run.cardId,
				run.repo,
				run.base,
				run.branch,
				run.task,
				run.provider,
				run.title ?? null,
				run.leaseId ?? null,
				run.state,
				run.startedAt,
			),
	);
}

/** Moves a run on; a finished run never moves again (a late report after Stop changes nothing). */
export async function moveCodingRun(write: HostWrite, sql: SqlStorage, id: string, state: RunState): Promise<CodingRun | undefined> {
	const run = codingRun(sql, id);
	if (!run || !LIVE.includes(run.state)) return undefined;
	await write((target) => void target.exec("UPDATE coding_runs SET state = ? WHERE id = ?", state, id));
	return { ...run, state };
}

export function setRunLease(write: HostWrite, id: string, leaseId: string | null): Promise<void> {
	return write((sql) => void sql.exec("UPDATE coding_runs SET lease_id = ? WHERE id = ?", leaseId, id));
}
