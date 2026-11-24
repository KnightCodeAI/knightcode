// Durable approvals (spec section 24): a pending approval holds an immutable SHA-256 digest of the exact action, the
// policy version and an expiry, and is consumed once, right before dispatch. A changed action, an expired approval or a
// revoked permission invalidates it. Copied from the Worker's bot/approvals.ts. There consumption was one synchronous
// read-and-update in the object's SQLite; here the row is locked (`FOR UPDATE`) in the consuming transaction, so two
// devices answering together, in any processes, get "ok" once.
import type { Approval, ApprovalWhy } from "@knightcode/bots-protocol";
import type { Sql } from "@knightcode/bots-ports";
import type { ActionIntent } from "../actions/actions.ts";

/** An approval card stays answerable for a day. */
export const APPROVAL_TTL_MS = 24 * 60 * 60_000;

export type ConsumeResult = "ok" | "used" | "changed" | "expired" | "revoked";

/** JSON with object keys sorted, so equal actions always serialize alike. */
function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (value && typeof value === "object")
		return `{${Object.keys(value)
			.sort()
			.filter((key) => (value as Record<string, unknown>)[key] !== undefined)
			.map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
			.join(",")}}`;
	return JSON.stringify(value) ?? "null";
}

/** SHA-256 (hex) of the canonical action. */
export async function digestOf(action: ActionIntent): Promise<string> {
	const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical(action)));
	return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

type Row = {
	id: string;
	bot_id: string;
	action_id: string;
	digest: string;
	action: ActionIntent;
	policy_version: number;
	expires_at: string;
	state: Approval["state"];
	why: ApprovalWhy | null;
	created_at: string;
	/** The covered action's delivery state (joined). */
	action_state?: "pending" | "sent" | "confirmed" | "unknown" | "failed" | null;
};

/** Approvals with their action's delivery state. */
const WITH_STATE =
	"SELECT approvals.*, actions.state AS action_state FROM approvals LEFT JOIN actions ON actions.id = approvals.action_id";

const OUTCOMES = { pending: "sending", sent: "done", confirmed: "done", failed: "failed", unknown: "unknown" } as const;

/** An approval as the client sees it, with the action it covers. */
export type StoredApproval = Approval & { actionId: string; createdAt: number };

const toApproval = (row: Row): StoredApproval => {
	const action = row.action;
	const expiresAt = Number(row.expires_at);
	return {
		id: row.id,
		botId: row.bot_id,
		actionId: row.action_id,
		digest: row.digest,
		action: {
			tool: action.tool,
			title: action.title,
			...(action.target ? { target: action.target } : {}),
			...(action.spend ? { spend: action.spend } : {}),
			...(action.change ? { change: action.change } : {}),
		},
		expiresAt,
		state: expiresAt <= Date.now() && row.state === "pending" ? "expired" : row.state,
		...(row.why ? { why: row.why } : {}),
		...(row.state === "allowed" && row.action_state ? { outcome: OUTCOMES[row.action_state] } : {}),
		createdAt: Number(row.created_at),
	};
};

/** The approval without the fields only the server uses, as routes and cards carry it. */
export function clientApproval(approval: StoredApproval): Approval {
	const { actionId: _action, createdAt: _created, ...plain } = approval;
	return plain;
}

/** Stores a pending approval for the exact `action` (recorded as `actionId`) under `policyVersion`. Runs in the account's scope. */
export async function createApproval(
	sql: Sql,
	input: {
		accountId: string;
		botId: string;
		actionId: string;
		action: ActionIntent;
		policyVersion: number;
		ttlMs: number;
		/** Why it waits for the owner, which the card says. */
		why?: ApprovalWhy;
	},
): Promise<StoredApproval> {
	const id = `apr_${crypto.randomUUID()}`;
	const now = Date.now();
	await sql.query(
		"INSERT INTO approvals (id, account_id, bot_id, action_id, digest, action, policy_version, expires_at, state, created_at, why) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', $9, $10)",
		[
			id,
			input.accountId,
			input.botId,
			input.actionId,
			await digestOf(input.action),
			JSON.stringify(input.action),
			input.policyVersion,
			now + input.ttlMs,
			now,
			input.why ? JSON.stringify(input.why) : null,
		],
	);
	await sql.query("UPDATE actions SET approval_id = $1 WHERE id = $2", [id, input.actionId]);
	return (await getApproval(sql, id))!;
}

/** A still-pending, unexpired approval for exactly this action, so asking twice shows one card. */
export async function pendingApprovalFor(sql: Sql, botId: string, action: ActionIntent): Promise<string | undefined> {
	const { rows } = await sql.query<{ id: string }>(
		"SELECT id FROM approvals WHERE bot_id = $1 AND digest = $2 AND state = 'pending' AND expires_at > $3 LIMIT 1",
		[botId, await digestOf(action), Date.now()],
	);
	return rows[0]?.id;
}

/** The approval, or undefined. Runs in the account's scope. */
export async function getApproval(sql: Sql, id: string): Promise<StoredApproval | undefined> {
	const { rows } = await sql.query<Row>(`${WITH_STATE} WHERE approvals.id = $1`, [id]);
	return rows[0] && toApproval(rows[0]);
}

/** The bot's approvals, newest first (`pending` only, or all). Runs in the account's scope. */
export async function botApprovals(sql: Sql, botId: string, only?: "pending"): Promise<StoredApproval[]> {
	const { rows } = await sql.query<Row>(
		`${WITH_STATE} WHERE approvals.bot_id = $1${only ? " AND approvals.state = 'pending' AND approvals.expires_at > $2" : ""} ORDER BY approvals.created_at DESC, approvals.id`,
		only ? [botId, Date.now()] : [botId],
	);
	return rows.map(toApproval);
}

/**
 * Consumes the approval for the action about to run, whose digest is `digest`. The row is locked until the
 * transaction ends: no other call can consume it in between. `policyVersion` is the current one; an approval granted
 * under another is revoked, as is a denied one. Runs in the account's scope.
 */
export async function consumeApproval(
	sql: Sql,
	id: string,
	digest: string,
	policyVersion?: number,
): Promise<ConsumeResult> {
	const { rows } = await sql.query<Row>("SELECT * FROM approvals WHERE id = $1 FOR UPDATE", [id]);
	const row = rows[0];
	if (!row || row.state === "denied") return "revoked";
	if (row.state === "allowed") return "used";
	if (row.state === "expired" || Number(row.expires_at) <= Date.now()) {
		await sql.query("UPDATE approvals SET state = 'expired' WHERE id = $1", [id]);
		return "expired";
	}
	if (policyVersion !== undefined && policyVersion !== row.policy_version) return "revoked";
	if (digest !== row.digest) return "changed";
	await sql.query("UPDATE approvals SET state = 'allowed' WHERE id = $1 AND state = 'pending'", [id]);
	return "ok";
}

/** Denies a pending approval; consuming it afterwards answers "revoked". Runs in the account's scope. */
export async function denyApproval(sql: Sql, id: string): Promise<void> {
	await sql.query("UPDATE approvals SET state = 'denied' WHERE id = $1 AND state = 'pending'", [id]);
}
