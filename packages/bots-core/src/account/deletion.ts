// Account deletion (spec section 15), the part the topics that have landed hold data for: a tombstone first, so
// recovery and jobs cannot recreate the account; then each bot's stored work (its durable storage, frames, inputs),
// the stored file bodies (the caller removes them before the rows, see files/deleteAccountObjects) and every account
// row. Copied from the Worker's account/deletion.ts. The integration provider's connections are revoked first
// (`revokeIntegrations`), while their credentials still exist, and so are bank links and Stripe customers (bots-adapters'
// `revokeBilling`); the computer arrives with its topic, removed before any row goes.
import type { Database, IntegrationProvider, Sql } from "@knightcode/bots-ports";

export interface DeletionReport {
	bots: number;
	r2Objects: number;
	revoked: { composio: number; plaid: number; stripe: number };
}

/** Tables with an `account_id` column, cleared row by row; per-bot rows go with their bot (ON DELETE CASCADE). */
const ACCOUNT_TABLES = [
	"integration_accounts",
	"shared_teams",
	"meetings",
	"api_tasks",
	"api_keys",
	"routine_feeds",
	"channel_replies",
	"channel_links",
	"link_codes",
	"slack_teams",
	"bot_addresses",
	"mail_correspondents",
	"mail_sends",
	"mail_health",
	"routine_triggers",
	"source_control_installations",
	"run_inputs",
	"routine_retries",
	"routine_runs",
	"routines",
	"notes",
	"notes_state",
	"note_vectors",
	"open_work",
	"memory_dream_state",
	"history_search",
	"history_search_state",
	"skill_revisions",
	"skill_files",
	"skills",
	"group_turns",
	"group_messages",
	"bot_groups",
	"bot_messages_seen",
	"bot_requests",
	"inbox_items",
	"inbox_tasks",
	"nudge_matters",
	"nudge_closures",
	"nudge_sources",
	"nudge_evidence",
	"nudge_checks",
	"nudge_spend",
	"push_subscriptions",
	"held_pushes",
	"coding_runs",
	"usage",
	"purchases",
	"spend_limits",
	"bank_links",
	"billing_journal",
	"credit_grants",
	"reservations",
	"balances",
	"passkeys",
	"shared_pages",
	"page_versions",
	"pages",
	"actions",
	"approvals",
	"host_entries",
	"provenance",
	"bot_frames",
	"bot_inputs",
	"account_events",
	"account_docs",
	"files",
	"vault_items",
	"vault_reveals",
	"provider_credentials",
	"enrollments",
	"sign_in_attempts",
	"security_events",
	"account_keys",
	"bots",
	"handles",
	"identities",
	"sessions",
] as const;

/** The durable tables, keyed by a bot's storage key. */
const DURABLE_TABLES = [
	"durable_document_revisions",
	"durable_documents",
	"durable_submissions",
	"durable_tasks",
	"durable_entries",
	"durable_conversations",
	"durable_record_ids",
	"durable_metadata",
	"durable_storages",
] as const;

/**
 * Revokes every connection the integration provider holds for the account, its registered events first (they hang on
 * the connections). A failure stops here, before anything is deleted: the tombstone keeps the account frozen and running
 * the deletion again finishes it. Returns how many connections were revoked.
 */
export async function revokeIntegrations(
	database: Database,
	provider: IntegrationProvider | undefined,
	accountId: string,
): Promise<number> {
	const { rows } = await database.system("delete: integration connections", (sql) =>
		sql.query<{ id: string }>("SELECT connected_account_id AS id FROM integration_accounts WHERE account_id = $1", [
			accountId,
		]),
	);
	if (rows.length === 0) return 0;
	if (!provider) throw new Error("Composio connections cannot be revoked without its key; deletion stopped");
	for (const instance of await provider.triggerInstances(accountId))
		if (!(await provider.deleteTrigger(instance.id)))
			throw new Error(`Composio did not remove the event ${instance.id}; deletion stopped`);
	let revoked = 0;
	for (const { id } of rows) {
		if (!(await provider.deleteConnection(id))) throw new Error(`Composio did not revoke ${id}; deletion stopped`);
		await database.system("delete: integration connection", (sql) =>
			sql.query("DELETE FROM integration_accounts WHERE connected_account_id = $1", [id]),
		);
		revoked++;
	}
	return revoked;
}

/** Writes the tombstone, in its own commit before anything is deleted. Runs in the system scope. */
export async function markDeleted(sql: Sql, accountId: string): Promise<void> {
	await sql.query("INSERT INTO deleted_accounts (account_id, deleted_at) VALUES ($1, $2) ON CONFLICT DO NOTHING", [
		accountId,
		Date.now(),
	]);
}

/**
 * Deletes every row of the account. Runs in the system scope, after `markDeleted` and once no bot of the account
 * runs anywhere (the caller holds each bot's lease or found it free), so no run writes after its rows are gone.
 */
export async function deleteAccountRows(sql: Sql, accountId: string): Promise<DeletionReport> {
	const { rows: bots } = await sql.query<{ id: string }>("SELECT id FROM bots WHERE account_id = $1", [accountId]);
	const { rows: storages } = await sql.query<{ storage_key: string }>(
		"SELECT storage_key FROM durable_storages WHERE account_id = $1",
		[accountId],
	);
	const { rows: emails } = await sql.query<{ email: string }>(
		"SELECT email FROM identities WHERE account_id = $1 AND email IS NOT NULL",
		[accountId],
	);
	for (const { storage_key } of storages)
		for (const table of DURABLE_TABLES) await sql.query(`DELETE FROM ${table} WHERE storage_key = $1`, [storage_key]);
	for (const table of ACCOUNT_TABLES) await sql.query(`DELETE FROM ${table} WHERE account_id = $1`, [accountId]);
	for (const { email } of emails) await sql.query("DELETE FROM email_codes WHERE email = $1", [email]);
	await sql.query("DELETE FROM accounts WHERE id = $1", [accountId]);
	return { bots: bots.length, r2Objects: 0, revoked: { composio: 0, plaid: 0, stripe: 0 } };
}
