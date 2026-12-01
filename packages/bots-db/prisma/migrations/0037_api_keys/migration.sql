-- Bots from scripts and other agents. `api_keys`: the owner's keys, stored hashed (only `hint`, the last characters,
-- is shown again); `scope` is 'read' (list bots, read chats and work) or 'work' (also send work); `outside` makes
-- what the key sends outside text instead of the owner's own words; `bots` limits the key to those bots (null: all).
-- `api_tasks`: work sent through a key, the answer its run gave, and where it waits on the owner. A request finds the
-- account by the key's hash, so that read runs in the system scope; everything after it in the account's.

CREATE TABLE api_keys (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  name text NOT NULL,
  key_hash text NOT NULL UNIQUE,
  hint text NOT NULL,
  scope text NOT NULL DEFAULT 'read',
  outside boolean NOT NULL DEFAULT false,
  bots jsonb,
  created_at bigint NOT NULL,
  last_used_at bigint,
  revoked_at bigint
);
CREATE INDEX api_keys_by_account ON api_keys (account_id, created_at);

CREATE TABLE api_tasks (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  bot_id text NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
  key_id text NOT NULL,
  text text NOT NULL,
  -- queued | working | waiting | done | failed
  status text NOT NULL DEFAULT 'queued',
  reply text,
  note text,
  progress jsonb NOT NULL DEFAULT '[]',
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
CREATE INDEX api_tasks_by_account ON api_tasks (account_id, created_at);
CREATE INDEX api_tasks_by_key ON api_tasks (key_id, created_at);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['api_keys', 'api_tasks'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id())', t || '_account', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (app_system()) WITH CHECK (app_system())', t || '_system', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO bots_app', t);
  END LOOP;
END $$;
