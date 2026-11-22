// A bot's coding runs: which card shows each, the hold that keeps the computer awake for it, and where it got to. A run
// is live from start until it opens a pull request, finds nothing to change, fails or is stopped; a finished run never
// moves again, in any process (the move is one conditional update). Activity lists them as the bot's long work.
// Copied from the Worker's coding/runs.ts, the repository parsing of coding/github.ts and the BotObject's
// #codingClientRuns; their edge changed from the bot's own SQLite to `coding_runs` rows in the account's scope.
import type { Run } from "@knightcode/bots-protocol";
import type { Sql } from "@knightcode/bots-ports";
import { hostEntry } from "../threads/host-entries.ts";
import { titleFor } from "./run-script.ts";

export type RunState = "starting" | "running" | "opened" | "no_changes" | "failed" | "stopped";

export interface CodingRun {
	id: string;
	botId: string;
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

/** "owner/name" in GitHub's own spelling rules; anything else is refused before a request is made. */
export function parseRepo(raw: string): string | undefined {
	const repo = raw
		.trim()
		.replace(/^https:\/\/github\.com\//i, "")
		.replace(/\.git$/i, "")
		.replace(/\/+$/, "");
	return /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(repo) && !repo.split("/")[1]!.startsWith(".")
		? repo
		: undefined;
}

/** The hidden line a coding run's pull request carries: which bot opened it. */
export const codingPrMarker = (botId: string) => `<!-- knightcode-bot: ${botId} -->`;

/** The bot a pull request's body names with its marker, if any. */
export const markedBot = (body: string) => /<!-- knightcode-bot: ([\w-]{1,80}) -->/.exec(body)?.[1];

/** One run, in the account's scope. */
export async function codingRun(sql: Sql, id: string): Promise<CodingRun | undefined> {
	const { rows } = await sql.query<Row>("SELECT * FROM coding_runs WHERE id = $1", [id]);
	return rows[0] && toRun(rows[0]);
}

/** A bot's runs, newest first (Activity). */
export async function botCodingRuns(sql: Sql, botId: string): Promise<CodingRun[]> {
	const { rows } = await sql.query<Row>(
		"SELECT * FROM coding_runs WHERE bot_id = $1 ORDER BY started_at DESC LIMIT 200",
		[botId],
	);
	return rows.map(toRun);
}

/** A bot's live runs, oldest first. */
export async function liveCodingRuns(sql: Sql, botId: string): Promise<CodingRun[]> {
	const { rows } = await sql.query<Row>(
		"SELECT * FROM coding_runs WHERE bot_id = $1 AND state IN ('starting', 'running') ORDER BY started_at",
		[botId],
	);
	return rows.map(toRun);
}

export async function insertCodingRun(sql: Sql, accountId: string, run: CodingRun): Promise<void> {
	await sql.query(
		"INSERT INTO coding_runs (id, account_id, bot_id, card_id, repo, base, branch, task, provider, title, lease_id, state, started_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)",
		[
			run.id,
			accountId,
			run.botId,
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
		],
	);
}

/** Moves a live run on; a finished run never moves again (a late report after Stop changes nothing). */
export async function moveCodingRun(sql: Sql, id: string, state: RunState): Promise<CodingRun | undefined> {
	const { rows } = await sql.query<Row>(
		"UPDATE coding_runs SET state = $1 WHERE id = $2 AND state IN ('starting', 'running') RETURNING *",
		[state, id],
	);
	return rows[0] && toRun(rows[0]);
}

export async function setRunLease(sql: Sql, id: string, leaseId: string | null): Promise<void> {
	await sql.query("UPDATE coding_runs SET lease_id = $1 WHERE id = $2", [leaseId, id]);
}

/** A bot's coding tasks as Activity shows them: long work it did for the owner, with how it ended. */
export async function codingClientRuns(sql: Sql, botId: string): Promise<Run[]> {
	const status: Record<RunState, Run["status"]> = {
		starting: "running",
		running: "running",
		opened: "succeeded",
		no_changes: "succeeded",
		failed: "failed",
		stopped: "stopped",
	};
	const runs: Run[] = [];
	for (const run of await botCodingRuns(sql, botId)) {
		// When it ended is on its card.
		const entry = await hostEntry(sql, botId, run.cardId);
		const finishedAt = entry?.kind === "card" && entry.card.type === "coding" ? entry.card.finishedAt : undefined;
		runs.push({
			id: run.id,
			botId,
			title: `Coding task in ${run.repo}: ${titleFor(run.title ?? run.task)}`,
			startedBy: "bot",
			status: status[run.state],
			startedAt: run.startedAt,
			...(finishedAt ? { endedAt: finishedAt } : {}),
		});
	}
	return runs;
}

type Row = {
	id: string;
	bot_id: string;
	card_id: string;
	repo: string;
	base: string;
	branch: string;
	task: string;
	provider: string;
	title: string | null;
	lease_id: string | null;
	state: RunState;
	started_at: string;
};

const toRun = (row: Row): CodingRun => ({
	id: row.id,
	botId: row.bot_id,
	cardId: row.card_id,
	repo: row.repo,
	base: row.base,
	branch: row.branch,
	task: row.task,
	provider: row.provider,
	...(row.title ? { title: row.title } : {}),
	...(row.lease_id ? { leaseId: row.lease_id } : {}),
	state: row.state,
	startedAt: Number(row.started_at),
});
