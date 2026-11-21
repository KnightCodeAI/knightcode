-- Connectors (spec section 9), for node-runtime.md phase 3b. `integration_accounts` lists the connections the
-- integration provider (Composio) holds for an account, newest last per app, so a disconnect or the account's
-- deletion can revoke every one of them there; `seq` orders them as the Worker's D1 rowid did. `plugin_catalog` is the
-- global index of the official plugin marketplaces, written by the worker's daily job and read by every account;
-- `global_docs` holds the provider's app list, one stored copy every process reads (the Worker kept it per object).
-- Everything else a connection has (its status, permissions, usage note, an MCP server's address and tools) is in the
-- account's documents; secrets are sealed in `provider_credentials` as `app:<id>`.

CREATE TABLE integration_accounts (
  connected_account_id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  app_id text NOT NULL,
  seq bigserial NOT NULL
);
CREATE INDEX integration_accounts_by_app ON integration_accounts (account_id, app_id, seq);

ALTER TABLE integration_accounts ENABLE ROW LEVEL SECURITY;
CREATE POLICY integration_accounts_account ON integration_accounts
  USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
CREATE POLICY integration_accounts_system ON integration_accounts USING (app_system()) WITH CHECK (app_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON integration_accounts TO bots_app;
GRANT USAGE, SELECT ON SEQUENCE integration_accounts_seq_seq TO bots_app;

-- No account_id: every account reads it; only the system scope (the index job) writes it.
CREATE TABLE plugin_catalog (
  id text PRIMARY KEY,
  marketplace text NOT NULL,
  entry jsonb NOT NULL,
  servers jsonb NOT NULL,
  skills jsonb NOT NULL,
  inert jsonb NOT NULL,
  indexed_at bigint NOT NULL
);
ALTER TABLE plugin_catalog ENABLE ROW LEVEL SECURITY;
CREATE POLICY plugin_catalog_read ON plugin_catalog FOR SELECT USING (true);
CREATE POLICY plugin_catalog_system ON plugin_catalog USING (app_system()) WITH CHECK (app_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON plugin_catalog TO bots_app;

-- Documents no account owns (the integration provider's app list), read and written only in the system scope.
CREATE TABLE global_docs (
  key text PRIMARY KEY,
  value jsonb NOT NULL
);
ALTER TABLE global_docs ENABLE ROW LEVEL SECURITY;
CREATE POLICY global_docs_system ON global_docs USING (app_system()) WITH CHECK (app_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON global_docs TO bots_app;
