-- The inbox (spec section 20) and pushes (section 15), for node-runtime.md phase 3b: the user object's `inbox` and
-- `tasks` (renamed `inbox_items` and `inbox_tasks`), the bot object's suggestions, and Web Push subscriptions with the
-- pushes held while the owner is active. When the owner was last active and whether previews are allowed are account
-- documents.

CREATE TABLE inbox_items (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  kind text NOT NULL,
  bot_id text NOT NULL,
  title text NOT NULL,
  detail text,
  entry_id text,
  approval_id text UNIQUE,
  created_at bigint NOT NULL,
  pinned boolean NOT NULL DEFAULT false,
  done boolean NOT NULL DEFAULT false,
  read boolean NOT NULL DEFAULT false
);
CREATE INDEX inbox_items_by_account ON inbox_items (account_id, done, pinned DESC, created_at DESC);
CREATE INDEX inbox_items_by_entry ON inbox_items (account_id, entry_id);

CREATE TABLE inbox_tasks (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  title text NOT NULL,
  owner_bot text,
  status text NOT NULL,
  due bigint,
  source text NOT NULL,
  created_at bigint NOT NULL
);
CREATE INDEX inbox_tasks_by_account ON inbox_tasks (account_id);

CREATE TABLE suggestions_made (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  bot_id text NOT NULL,
  kind text NOT NULL,
  title text NOT NULL,
  at bigint NOT NULL
);
CREATE INDEX suggestions_made_by_bot ON suggestions_made (bot_id, at);

CREATE TABLE suggestions_dismissed (
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  bot_id text NOT NULL,
  kind text NOT NULL,
  count integer NOT NULL,
  last_at bigint NOT NULL,
  PRIMARY KEY (bot_id, kind)
);

CREATE TABLE push_subscriptions (
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  endpoint text NOT NULL,
  p256dh text NOT NULL,
  auth text NOT NULL,
  created_at bigint NOT NULL,
  PRIMARY KEY (account_id, endpoint)
);

CREATE TABLE held_pushes (
  seq bigserial PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  title text NOT NULL,
  body text,
  path text,
  tag text
);
CREATE INDEX held_pushes_by_account ON held_pushes (account_id, seq);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['inbox_items', 'inbox_tasks', 'suggestions_made', 'suggestions_dismissed', 'push_subscriptions', 'held_pushes'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id())', t || '_account', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (app_system()) WITH CHECK (app_system())', t || '_system', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO bots_app', t);
  END LOOP;
END $$;
GRANT USAGE, SELECT ON SEQUENCE held_pushes_seq_seq TO bots_app;
