/**
 * The tables of a `PostgresStorage`. One set of tables holds many storages, each keyed by `storage_key` (one per
 * conversation tree the host owns, such as a bot). Hosts apply this DDL with their own migration tool, as the owner of
 * the schema; a storage never creates or alters tables when it opens, so its login needs no CREATE right.
 *
 * Immutable history: never change an existing statement of a version, add a new version instead.
 */
export const POSTGRES_SCHEMA_VERSIONS: readonly { readonly version: number; readonly statements: readonly string[] }[] =
	[
		{
			version: 1,
			statements: [
				// next_id is text: a bigint above 2^53 would lose precision in JavaScript numbers.
				`CREATE TABLE durable_metadata (
				storage_key text PRIMARY KEY,
				next_id text NOT NULL,
				next_seq bigint NOT NULL
			)`,
				`CREATE TABLE durable_record_ids (
				storage_key text NOT NULL,
				id bigint NOT NULL,
				record_type text NOT NULL CHECK (record_type IN ('conversation', 'entry', 'task', 'submission', 'document')),
				PRIMARY KEY (storage_key, id)
			)`,
				`CREATE TABLE durable_conversations (
				storage_key text NOT NULL,
				id bigint NOT NULL,
				owner_conversation_id bigint,
				owner_task_id bigint,
				record text NOT NULL,
				PRIMARY KEY (storage_key, id)
			)`,
				`CREATE INDEX durable_conversations_by_owner_conversation ON durable_conversations (storage_key, owner_conversation_id, id)`,
				`CREATE INDEX durable_conversations_by_owner_task ON durable_conversations (storage_key, owner_task_id, id)`,
				`CREATE TABLE durable_entries (
				storage_key text NOT NULL,
				id bigint NOT NULL,
				conversation_id bigint NOT NULL,
				head bigint,
				commit_seq bigint NOT NULL,
				record text NOT NULL,
				PRIMARY KEY (storage_key, id)
			)`,
				`CREATE INDEX durable_entries_by_conversation ON durable_entries (storage_key, conversation_id, id DESC)`,
				`CREATE INDEX durable_entry_heads_by_conversation ON durable_entries (storage_key, conversation_id, id DESC) WHERE head IS NOT NULL`,
				`CREATE TABLE durable_tasks (
				storage_key text NOT NULL,
				id bigint NOT NULL,
				conversation_id bigint NOT NULL,
				kind text NOT NULL,
				status text NOT NULL CHECK (status IN ('pending', 'running', 'waiting', 'sleeping', 'completing', 'terminal')),
				abort_requested boolean NOT NULL,
				background boolean NOT NULL,
				record text NOT NULL,
				PRIMARY KEY (storage_key, id)
			)`,
				`CREATE INDEX durable_tasks_by_status ON durable_tasks (storage_key, status, id)`,
				`CREATE INDEX durable_tasks_by_conversation ON durable_tasks (storage_key, conversation_id, id)`,
				`CREATE INDEX durable_tasks_by_kind ON durable_tasks (storage_key, kind, id)`,
				`CREATE TABLE durable_submissions (
				storage_key text NOT NULL,
				id bigint NOT NULL,
				conversation_id bigint NOT NULL,
				request_id text,
				status text NOT NULL CHECK (status IN ('queued', 'placed', 'done', 'unanswered')),
				record text NOT NULL,
				PRIMARY KEY (storage_key, id)
			)`,
				`CREATE INDEX durable_submissions_by_request ON durable_submissions (storage_key, conversation_id, request_id)`,
				`CREATE INDEX durable_submissions_by_conversation ON durable_submissions (storage_key, conversation_id, id)`,
				`CREATE INDEX durable_submissions_by_status ON durable_submissions (storage_key, status, id)`,
				`CREATE TABLE durable_documents (
				storage_key text NOT NULL,
				id bigint NOT NULL,
				kind text NOT NULL,
				family smallint NOT NULL CHECK (family IN (0, 1)),
				key_value text NOT NULL,
				scope_kind text NOT NULL CHECK (scope_kind IN ('session', 'conversation', 'task')),
				owner_id bigint NOT NULL,
				created_at bigint NOT NULL,
				retired_at bigint,
				record text NOT NULL,
				PRIMARY KEY (storage_key, id)
			)`,
				`CREATE INDEX durable_documents_by_address
				ON durable_documents (storage_key, kind, scope_kind, owner_id, family, key_value, created_at DESC, retired_at)`,
				`CREATE INDEX durable_documents_by_scope ON durable_documents (storage_key, scope_kind, owner_id, id)`,
				`CREATE INDEX durable_documents_by_scope_kind ON durable_documents (storage_key, scope_kind, owner_id, kind, id)`,
				`CREATE TABLE durable_document_revisions (
				storage_key text NOT NULL,
				document_id bigint NOT NULL,
				seq bigint NOT NULL,
				kind text NOT NULL CHECK (kind IN ('base', 'delta')),
				version integer NOT NULL,
				content text NOT NULL,
				PRIMARY KEY (storage_key, document_id, seq)
			)`,
				`CREATE INDEX durable_document_revisions_by_kind ON durable_document_revisions (storage_key, document_id, kind, seq DESC)`,
			],
		},
	];

/** The tables of the schema, for hosts that grant or secure them one by one. */
export const POSTGRES_TABLES = [
	"durable_metadata",
	"durable_record_ids",
	"durable_conversations",
	"durable_entries",
	"durable_tasks",
	"durable_submissions",
	"durable_documents",
	"durable_document_revisions",
] as const;
