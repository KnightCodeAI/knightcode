-- Accounts and sign-in (the account and auth topics) and the bots table, for the first working slice (node-runtime.md
-- section 9.6). Times are epoch milliseconds (bigint), as the code that moves here keeps them.
--
-- Row-level security: tables of one account compare account_id with app_account_id(). Sign-in reads identities,
-- sessions, OAuth states and email codes before any account is known, so those run in the audited system scope.

CREATE TABLE accounts (
  id text PRIMARY KEY,
  workspace_id text NOT NULL,
  email text,
  name text,
  created_at bigint NOT NULL
);
CREATE INDEX accounts_by_email ON accounts (email);

CREATE TABLE identities (
  provider text NOT NULL,
  subject text NOT NULL,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  email text,
  created_at bigint NOT NULL,
  PRIMARY KEY (provider, subject)
);
CREATE INDEX identities_by_account ON identities (account_id);

CREATE TABLE handles (
  handle text PRIMARY KEY,
  account_id text NOT NULL UNIQUE REFERENCES accounts (id) ON DELETE CASCADE,
  created_at bigint NOT NULL
);

-- Only the SHA-256 of a session token is stored.
CREATE TABLE sessions (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  workspace_id text NOT NULL,
  client text NOT NULL CHECK (client IN ('web', 'desktop', 'cli')),
  created_at bigint NOT NULL,
  expires_at bigint NOT NULL,
  revoked_at bigint
);
CREATE INDEX sessions_by_account ON sessions (account_id);

CREATE TABLE oauth_states (
  state text PRIMARY KEY,
  provider text NOT NULL,
  next text NOT NULL,
  created_at bigint NOT NULL
);

CREATE TABLE email_codes (
  email text PRIMARY KEY,
  code_hash text NOT NULL,
  expires_at bigint NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  sent_at bigint NOT NULL DEFAULT 0,
  sends integer NOT NULL DEFAULT 0,
  window_start bigint NOT NULL DEFAULT 0
);

-- Accounts deleted for good: every job checks this before it recreates anything.
CREATE TABLE deleted_accounts (
  account_id text PRIMARY KEY,
  deleted_at bigint NOT NULL
);

CREATE TABLE bots (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  name text NOT NULL,
  purpose text NOT NULL DEFAULT '',
  managed_by text,
  sort_order integer NOT NULL DEFAULT 0,
  created_at bigint NOT NULL
);
CREATE INDEX bots_by_account ON bots (account_id, sort_order, created_at);

-- A bot's own key/value state (the Worker's bot_meta: owner, model, created_at, last_activity, last_preview...) and
-- its settings with their history (tools/settings-tool.ts), one row of settings per bot.
CREATE TABLE bot_meta (
  account_id text NOT NULL,
  bot_id text NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
  key text NOT NULL,
  value text NOT NULL,
  PRIMARY KEY (bot_id, key)
);
CREATE TABLE bot_settings (
  account_id text NOT NULL,
  bot_id text PRIMARY KEY REFERENCES bots (id) ON DELETE CASCADE,
  value jsonb NOT NULL
);
CREATE TABLE bot_settings_history (
  account_id text NOT NULL,
  bot_id text NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
  version integer NOT NULL,
  value jsonb NOT NULL,
  at bigint NOT NULL,
  PRIMARY KEY (bot_id, version)
);

-- The account's JSON documents (the Worker's UserObject docs and user_meta: profile, sidebar flags, sections,
-- onboarding, last activity...).
CREATE TABLE account_docs (
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  key text NOT NULL,
  value jsonb NOT NULL,
  PRIMARY KEY (account_id, key)
);

-- Account events for the UI's socket (a bot changed, started or finished work, replied): the process that made the
-- change appends one and signals account:<id> with its seq; every API process with a socket of that account reads
-- the rows it has not sent. Kept briefly: a socket that reconnects reloads what it shows.
CREATE TABLE account_events (
  account_id text NOT NULL,
  seq bigserial PRIMARY KEY,
  event jsonb NOT NULL,
  at bigint NOT NULL
);
CREATE INDEX account_events_by_account ON account_events (account_id, seq);

-- Row-level security.
ALTER TABLE accounts ENABLE ROW LEVEL SECURITY;
CREATE POLICY accounts_account ON accounts USING (id = app_account_id()) WITH CHECK (id = app_account_id());
CREATE POLICY accounts_system ON accounts USING (app_system()) WITH CHECK (app_system());

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['identities', 'handles', 'sessions', 'bots', 'bot_meta', 'bot_settings', 'bot_settings_history', 'account_docs', 'account_events']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id())', t || '_account', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (app_system()) WITH CHECK (app_system())', t || '_system', t);
  END LOOP;
  -- No account owns these rows: the system scope only.
  FOREACH t IN ARRAY ARRAY['oauth_states', 'email_codes', 'deleted_accounts']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (app_system()) WITH CHECK (app_system())', t || '_system', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  accounts, identities, handles, sessions, oauth_states, email_codes, deleted_accounts, bots, bot_meta, bot_settings,
  bot_settings_history, account_docs, account_events
  TO bots_app;
GRANT USAGE, SELECT ON SEQUENCE account_events_seq_seq TO bots_app;
