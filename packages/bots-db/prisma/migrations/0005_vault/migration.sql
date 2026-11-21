-- The vault topic and the account's security log, for node-runtime.md phase 3b: vault items (API credentials,
-- logins, command variables) and each reveal of one; model provider credentials; the desktop app's one-time
-- enrollment tokens; provider sign-ins running from the website, as a row any replica reads; and the security log.
-- Every value is sealed with the account's data key (account_keys) before it is stored here.

CREATE TABLE vault_items (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('api', 'login', 'env')),
  name text NOT NULL,
  origin text,
  injection text,
  header text,
  -- A login's field names, kept beside the sealed value so listing never opens it.
  fields jsonb,
  sealed text NOT NULL,
  created_at bigint NOT NULL
);
CREATE INDEX vault_items_by_account ON vault_items (account_id, created_at DESC);

CREATE TABLE vault_reveals (
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  item_id text NOT NULL,
  purpose text NOT NULL,
  at bigint NOT NULL
);
CREATE INDEX vault_reveals_by_account ON vault_reveals (account_id, at);

CREATE TABLE provider_credentials (
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  provider text NOT NULL,
  type text NOT NULL,
  sealed text NOT NULL,
  updated_at bigint NOT NULL,
  PRIMARY KEY (account_id, provider)
);

-- Only the SHA-256 of an enrollment token is stored.
CREATE TABLE enrollments (
  token_hash text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  provider text NOT NULL,
  expires_at bigint NOT NULL
);

-- A sign-in running in one bots-api process; every replica reads its state here. An answer (the code the person pasted
-- back) waits in `answer` and a cancel in `cancelled` until the process running it, told by a signal on
-- sign-in:<account>:<provider>, takes them.
CREATE TABLE sign_in_attempts (
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  provider text NOT NULL,
  attempt text NOT NULL,
  state jsonb NOT NULL,
  answer text,
  cancelled boolean NOT NULL DEFAULT false,
  updated_at bigint NOT NULL,
  PRIMARY KEY (account_id, provider)
);

CREATE TABLE security_events (
  id bigserial PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  at bigint NOT NULL,
  kind text NOT NULL,
  text text NOT NULL,
  bot_id text
);
CREATE INDEX security_events_by_account ON security_events (account_id, id DESC);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['vault_items', 'vault_reveals', 'provider_credentials', 'enrollments', 'sign_in_attempts', 'security_events']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id())', t || '_account', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (app_system()) WITH CHECK (app_system())', t || '_system', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON vault_items, vault_reveals, provider_credentials, enrollments, sign_in_attempts, security_events TO bots_app;
GRANT USAGE, SELECT ON SEQUENCE security_events_id_seq TO bots_app;
