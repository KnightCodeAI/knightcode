-- The runtime: leases, the agent harness's storage, the live view's frames and the desktop relay.

-- Leases (src/leases.ts): which process does a piece of work now. Holders are processes, not accounts: no RLS.
CREATE SEQUENCE leases_fence_seq;
CREATE TABLE leases (
  key text PRIMARY KEY,
  fence bigint NOT NULL,
  expires_at timestamptz(3) NOT NULL
);
GRANT USAGE, SELECT ON SEQUENCE leases_fence_seq TO bots_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE leases TO bots_app;

-- The agent harness's storage (@knightcode/durable storage/postgres, schema version 1, copied verbatim; the test
-- durable-schema.test.ts holds the copy equal to the package's). One storage per bot, keyed `bot:<id>`.
CREATE TABLE durable_metadata ( storage_key text PRIMARY KEY, next_id text NOT NULL, next_seq bigint NOT NULL );
CREATE TABLE durable_record_ids ( storage_key text NOT NULL, id bigint NOT NULL, record_type text NOT NULL CHECK (record_type IN ('conversation', 'entry', 'task', 'submission', 'document')), PRIMARY KEY (storage_key, id) );
CREATE TABLE durable_conversations ( storage_key text NOT NULL, id bigint NOT NULL, owner_conversation_id bigint, owner_task_id bigint, record text NOT NULL, PRIMARY KEY (storage_key, id) );
CREATE INDEX durable_conversations_by_owner_conversation ON durable_conversations (storage_key, owner_conversation_id, id);
CREATE INDEX durable_conversations_by_owner_task ON durable_conversations (storage_key, owner_task_id, id);
CREATE TABLE durable_entries ( storage_key text NOT NULL, id bigint NOT NULL, conversation_id bigint NOT NULL, head bigint, commit_seq bigint NOT NULL, record text NOT NULL, PRIMARY KEY (storage_key, id) );
CREATE INDEX durable_entries_by_conversation ON durable_entries (storage_key, conversation_id, id DESC);
CREATE INDEX durable_entry_heads_by_conversation ON durable_entries (storage_key, conversation_id, id DESC) WHERE head IS NOT NULL;
CREATE TABLE durable_tasks ( storage_key text NOT NULL, id bigint NOT NULL, conversation_id bigint NOT NULL, kind text NOT NULL, status text NOT NULL CHECK (status IN ('pending', 'running', 'waiting', 'sleeping', 'completing', 'terminal')), abort_requested boolean NOT NULL, background boolean NOT NULL, record text NOT NULL, PRIMARY KEY (storage_key, id) );
CREATE INDEX durable_tasks_by_status ON durable_tasks (storage_key, status, id);
CREATE INDEX durable_tasks_by_conversation ON durable_tasks (storage_key, conversation_id, id);
CREATE INDEX durable_tasks_by_kind ON durable_tasks (storage_key, kind, id);
CREATE TABLE durable_submissions ( storage_key text NOT NULL, id bigint NOT NULL, conversation_id bigint NOT NULL, request_id text, status text NOT NULL CHECK (status IN ('queued', 'placed', 'done', 'unanswered')), record text NOT NULL, PRIMARY KEY (storage_key, id) );
CREATE INDEX durable_submissions_by_request ON durable_submissions (storage_key, conversation_id, request_id);
CREATE INDEX durable_submissions_by_conversation ON durable_submissions (storage_key, conversation_id, id);
CREATE INDEX durable_submissions_by_status ON durable_submissions (storage_key, status, id);
CREATE TABLE durable_documents ( storage_key text NOT NULL, id bigint NOT NULL, kind text NOT NULL, family smallint NOT NULL CHECK (family IN (0, 1)), key_value text NOT NULL, scope_kind text NOT NULL CHECK (scope_kind IN ('session', 'conversation', 'task')), owner_id bigint NOT NULL, created_at bigint NOT NULL, retired_at bigint, record text NOT NULL, PRIMARY KEY (storage_key, id) );
CREATE INDEX durable_documents_by_address ON durable_documents (storage_key, kind, scope_kind, owner_id, family, key_value, created_at DESC, retired_at);
CREATE INDEX durable_documents_by_scope ON durable_documents (storage_key, scope_kind, owner_id, id);
CREATE INDEX durable_documents_by_scope_kind ON durable_documents (storage_key, scope_kind, owner_id, kind, id);
CREATE TABLE durable_document_revisions ( storage_key text NOT NULL, document_id bigint NOT NULL, seq bigint NOT NULL, kind text NOT NULL CHECK (kind IN ('base', 'delta')), version integer NOT NULL, content text NOT NULL, PRIMARY KEY (storage_key, document_id, seq) );
CREATE INDEX durable_document_revisions_by_kind ON durable_document_revisions (storage_key, document_id, kind, seq DESC);

-- Which account each durable storage belongs to: the durable tables carry only storage_key, so their row-level
-- security looks the account up here. A storage is registered before its first commit (src/harness-storage.ts).
CREATE TABLE durable_storages (
  storage_key text PRIMARY KEY,
  account_id text NOT NULL,
  created_at timestamptz(3) NOT NULL DEFAULT now()
);
CREATE INDEX durable_storages_by_account ON durable_storages (account_id);

ALTER TABLE durable_storages ENABLE ROW LEVEL SECURITY;
CREATE POLICY durable_storages_account ON durable_storages
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
CREATE POLICY durable_storages_system ON durable_storages USING (app_system()) WITH CHECK (app_system());

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['durable_metadata', 'durable_record_ids', 'durable_conversations', 'durable_entries',
    'durable_tasks', 'durable_submissions', 'durable_documents', 'durable_document_revisions']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I USING (EXISTS (SELECT 1 FROM durable_storages s WHERE s.storage_key = %I.storage_key AND s.account_id = app_account_id())) WITH CHECK (EXISTS (SELECT 1 FROM durable_storages s WHERE s.storage_key = %I.storage_key AND s.account_id = app_account_id()))',
      t || '_account', t, t, t);
    EXECUTE format('CREATE POLICY %I ON %I USING (app_system()) WITH CHECK (app_system())', t || '_system', t);
  END LOOP;
END $$;

-- The live view's deliveries (a full view or the ops that move it one version on), written by the process running a
-- bot, read by every API process that holds a socket subscribed to it. Kept for the catch-up window only.
CREATE TABLE bot_frames (
  account_id text NOT NULL,
  bot_id text NOT NULL,
  version bigint NOT NULL,
  kind text NOT NULL CHECK (kind IN ('view', 'ops')),
  frame text NOT NULL,
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (bot_id, version)
);
ALTER TABLE bot_frames ENABLE ROW LEVEL SECURITY;
CREATE POLICY bot_frames_account ON bot_frames USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
CREATE POLICY bot_frames_system ON bot_frames USING (app_system()) WITH CHECK (app_system());

-- Requests to the owner's desktop app, relayed to the process holding its socket (node-runtime.md section 7.3).
-- A request is answered once, in chunks over NOTIFY; the row records that it was taken, so it is never sent twice.
CREATE TABLE desktop_requests (
  id text PRIMARY KEY,
  account_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('exec', 'tunnel')),
  request text NOT NULL,
  state text NOT NULL CHECK (state IN ('queued', 'taken', 'done', 'failed')) DEFAULT 'queued',
  taken_fence bigint,
  created_at timestamptz(3) NOT NULL DEFAULT now()
);
CREATE INDEX desktop_requests_queued ON desktop_requests (account_id, created_at) WHERE state = 'queued';
ALTER TABLE desktop_requests ENABLE ROW LEVEL SECURITY;
CREATE POLICY desktop_requests_account ON desktop_requests
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
CREATE POLICY desktop_requests_system ON desktop_requests USING (app_system()) WITH CHECK (app_system());

GRANT SELECT, INSERT, UPDATE, DELETE ON
  durable_metadata, durable_record_ids, durable_conversations, durable_entries, durable_tasks, durable_submissions,
  durable_documents, durable_document_revisions, durable_storages, bot_frames, desktop_requests
  TO bots_app;

-- Inputs for a bot, written by whichever process received them (a message, an answer, an event) and taken by the
-- process running the bot, which submits each to the bot's harness with its request id: a retake after a crash finds
-- the submission already admitted, so an input is never placed twice.
CREATE TABLE bot_inputs (
  id text PRIMARY KEY,
  account_id text NOT NULL,
  bot_id text NOT NULL,
  input text NOT NULL,
  created_at timestamptz(3) NOT NULL DEFAULT now()
);
CREATE INDEX bot_inputs_by_bot ON bot_inputs (bot_id, created_at);
ALTER TABLE bot_inputs ENABLE ROW LEVEL SECURITY;
CREATE POLICY bot_inputs_account ON bot_inputs USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
CREATE POLICY bot_inputs_system ON bot_inputs USING (app_system()) WITH CHECK (app_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON bot_inputs TO bots_app;
