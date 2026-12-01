// Action records (spec section 24): every outward write is committed as a record before it is sent, with a stable id,
// the intent, the approval that covers it and its delivery state. The state moves to `unknown` before each send, so a
// crash or an error mid-send leaves the outcome unknown, and an action whose adapter can neither dedupe nor check is
// never sent twice. Copied from the Worker's bot/actions.ts. There the bot object serialized deliveries of one action;
// here any process may deliver it, so a delivery first claims the action (a conditional UPDATE only one wins, which
// sets `sending_until`) and every other delivery leaves a claimed action alone until the claim settles or lapses.
import type { Database, Sql } from "@knightcode/bots-ports";

/** One outward write a bot wants to make. */
export interface ActionIntent {
	/** The tool or adapter action, such as "email.send" or "github.comment". */
	tool: string;
	/** One line for the approval card. */
	title: string;
	/** What it acts on: a recipient, a repository, a site. */
	target?: string;
	/** The exact payload, part of the approval digest. */
	args: unknown;
	spend?: { merchant: string; amount: number; currency: string; item: string };
	/** The full change, for instruction or model edits: shown on the approval card. */
	change?: { before: string; after: string };
}

export type ActionState = "pending" | "sent" | "confirmed" | "unknown" | "failed";

export interface ActionRecord {
	id: string;
	botId: string;
	intent: ActionIntent;
	approvalId?: string;
	state: ActionState;
	attempts: number;
	error?: string;
}

/** What one send reports: sent (confirmed when the destination acknowledged it), or not sent at all. */
/** `retryable: false`: definitely not sent and never will be as things stand (no mail set up, say), so it is not tried again. */
export type DeliveryResult = { ok: true; confirmed?: boolean } | { ok: false; error: string; retryable?: boolean };

export type WriteAdapter = {
	id: string;
	/** idempotent: the destination honours the action id; reconcilable: `check` says whether it happened; neither. */
	kind: "idempotent" | "reconcilable" | "neither";
	send(action: ActionRecord): Promise<DeliveryResult>;
	check?(action: ActionRecord): Promise<"done" | "not_done" | "unknown">;
};

type Row = {
	id: string;
	bot_id: string;
	intent: ActionIntent;
	approval_id: string | null;
	state: ActionState;
	attempts: number;
	error: string | null;
	sending_until: string | null;
};

/** How long a delivery's claim lasts: longer than any send; after it, a crashed send's outcome is resolved. */
const SENDING_MS = 5 * 60_000;

const toRecord = (row: Row): ActionRecord => ({
	id: row.id,
	botId: row.bot_id,
	intent: row.intent,
	...(row.approval_id ? { approvalId: row.approval_id } : {}),
	state: row.state,
	attempts: row.attempts,
	...(row.error ? { error: row.error } : {}),
});

/** Commits a pending record for `intent`; `id` makes a retried call find the same record. Runs in the account's scope. */
export async function recordAction(
	sql: Sql,
	accountId: string,
	botId: string,
	intent: ActionIntent,
	options: { id?: string; approvalId?: string } = {},
): Promise<ActionRecord> {
	const id = options.id ?? `act_${crypto.randomUUID()}`;
	await sql.query(
		"INSERT INTO actions (id, account_id, bot_id, intent, approval_id, state, created_at) VALUES ($1, $2, $3, $4, $5, 'pending', $6) ON CONFLICT (id) DO NOTHING",
		[id, accountId, botId, JSON.stringify(intent), options.approvalId ?? null, Date.now()],
	);
	return (await getAction(sql, id))!;
}

/** The action, or undefined. Runs in the account's scope. */
export async function getAction(sql: Sql, id: string): Promise<ActionRecord | undefined> {
	const { rows } = await sql.query<Row>("SELECT * FROM actions WHERE id = $1", [id]);
	return rows[0] && toRecord(rows[0]);
}

/** Marks an action as approved for delivery, so delivery resumes after a failure or a lost process until it settles. */
export async function markApproved(sql: Sql, id: string, allowedBy?: string): Promise<void> {
	await sql.query(
		"UPDATE actions SET approved_at = $1, allowed_by = COALESCE($3, allowed_by) WHERE id = $2 AND approved_at IS NULL",
		[Date.now(), id, allowedBy?.slice(0, 400) ?? null],
	);
}

/** Approved actions of the bot not yet settled: pending (not sent yet, or a definite failure), or unknown and safe to resolve. */
export async function deliveriesToResume(sql: Sql, botId: string): Promise<string[]> {
	const { rows } = await sql.query<{ id: string }>(
		"SELECT id FROM actions WHERE bot_id = $1 AND approved_at IS NOT NULL AND state IN ('pending', 'unknown') ORDER BY created_at",
		[botId],
	);
	return rows.map((row) => row.id);
}

/** How many of the bot's actions with `tool` were approved since `since` (a grant's limits). Runs in the account's scope. */
export async function approvedSince(sql: Sql, botId: string, tool: string, since: number): Promise<number> {
	const { rows } = await sql.query<{ n: string }>(
		"SELECT COUNT(*) AS n FROM actions WHERE bot_id = $1 AND intent->>'tool' = $2 AND approved_at >= $3",
		[botId, tool, since],
	);
	return Number(rows[0]?.n ?? 0);
}

/**
 * Sends the action once if that is safe, and returns its state. Sent and confirmed actions are left alone. An unknown
 * outcome is resolved by the adapter's kind: a reconcilable adapter checks first, an idempotent one sends again, and
 * `neither` never sends again (the bot reports it and asks). Each step is its own transaction in the account's scope;
 * no transaction is held open across a send.
 */
export async function dispatch(
	database: Database,
	accountId: string,
	actionId: string,
	adapter: WriteAdapter,
): Promise<ActionState> {
	const inAccount = <T>(work: (sql: Sql) => Promise<T>) => database.account(accountId, work);
	const row = (await inAccount((sql) => sql.query<Row>("SELECT * FROM actions WHERE id = $1", [actionId]))).rows[0];
	if (!row) return "failed";
	const current = toRecord(row);
	// Another delivery is sending it now: its outcome is not known yet, and only that delivery settles it.
	if (row.sending_until !== null && Number(row.sending_until) > Date.now()) return current.state;
	if (current.state === "sent" || current.state === "confirmed" || current.state === "failed") return current.state;
	if (current.state === "unknown") {
		if (adapter.kind === "neither") return "unknown";
		if (adapter.kind === "reconcilable") {
			const found = adapter.check ? await adapter.check(current).catch(() => "unknown" as const) : "unknown";
			if (found === "done") {
				await inAccount((sql) => setState(sql, current.id, "confirmed"));
				return "confirmed";
			}
			if (found === "unknown") return "unknown";
		}
	}
	// In flight the outcome is unknown: a crash from here on leaves it so. Only the delivery whose claim lands may send;
	// one that finds the action changed meanwhile (another delivery claimed it) leaves it to that one.
	const claimed = await inAccount((sql) =>
		sql.query(
			"UPDATE actions SET state = 'unknown', attempts = attempts + 1, sending_until = $4 WHERE id = $1 AND state = $2 AND attempts = $3 AND (sending_until IS NULL OR sending_until <= $5)",
			[current.id, current.state, current.attempts, Date.now() + SENDING_MS, Date.now()],
		),
	);
	if (!claimed.rowCount) return (await inAccount((sql) => getAction(sql, actionId)))?.state ?? "failed";
	let result: DeliveryResult;
	try {
		result = await adapter.send({ ...current, state: "unknown", attempts: current.attempts + 1 });
	} catch (error) {
		await inAccount((sql) =>
			setState(sql, current.id, "unknown", error instanceof Error ? error.message : String(error)),
		);
		return "unknown";
	}
	if (result.ok) {
		const state = result.confirmed ? "confirmed" : "sent";
		await inAccount((sql) => setState(sql, current.id, state));
		return state;
	}
	// Definitely not sent: safe to try again, unless trying again cannot help.
	const state = result.retryable === false ? "failed" : "pending";
	await inAccount((sql) => setState(sql, current.id, state, result.error));
	return state;
}

/** Sends until the action is sent, confirmed or unknown; a send that definitely failed is tried up to `attempts` times. */
export async function deliverWithRetries(
	database: Database,
	accountId: string,
	actionId: string,
	adapter: WriteAdapter,
	attempts = 3,
): Promise<ActionState> {
	let state: ActionState = "pending";
	for (let attempt = 0; attempt < attempts; attempt++) {
		state = await dispatch(database, accountId, actionId, adapter);
		if (state !== "pending") return state;
	}
	return state;
}

/** Settles the state and ends any delivery's claim. */
async function setState(sql: Sql, id: string, state: ActionState, error?: string): Promise<void> {
	await sql.query("UPDATE actions SET state = $1, error = $2, sending_until = NULL WHERE id = $3", [
		state,
		error ?? null,
		id,
	]);
}
