-- Files (the files topic) and each account's data key (the vault topic), for node-runtime.md phase 3b. A file's body
-- lives in object storage under files/<account>/<id>, sealed with the account's data key and the file's id as AAD;
-- this table is the index the Worker kept in the user object. The data key is stored wrapped by the key-encryption
-- key (ENCRYPTION_KEY), as the Worker's data_key table held it wrapped by the Secrets Store key.

CREATE TABLE account_keys (
  account_id text PRIMARY KEY REFERENCES accounts (id) ON DELETE CASCADE,
  wrapped text NOT NULL,
  created_at bigint NOT NULL
);

CREATE TABLE files (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  name text NOT NULL,
  size bigint NOT NULL,
  mime text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('attachment', 'bot-output', 'knowledge')),
  bot_id text,
  pinned boolean NOT NULL DEFAULT false,
  created_at bigint NOT NULL
);
CREATE INDEX files_by_account ON files (account_id, created_at);
CREATE INDEX files_by_bot_kind ON files (account_id, bot_id, kind);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['account_keys', 'files']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id())', t || '_account', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (app_system()) WITH CHECK (app_system())', t || '_system', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON account_keys, files TO bots_app;
