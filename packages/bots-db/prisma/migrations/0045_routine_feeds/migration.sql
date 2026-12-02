-- The account's routines as a calendar feed: a calendar app subscribes to its secret URL. Only the token's hash is kept
-- (the URL is shown once, and a new one replaces it); a request finds the account by it, in the system scope.
CREATE TABLE routine_feeds (
  account_id text PRIMARY KEY REFERENCES accounts (id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  created_at bigint NOT NULL,
  last_read_at bigint
);

ALTER TABLE routine_feeds ENABLE ROW LEVEL SECURITY;
CREATE POLICY routine_feeds_account ON routine_feeds USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
CREATE POLICY routine_feeds_system ON routine_feeds USING (app_system()) WITH CHECK (app_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON routine_feeds TO bots_app;
