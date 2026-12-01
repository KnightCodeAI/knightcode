-- Team files shared by link: a snapshot of a group's team file, served at /t/<token> to whoever holds the link (who
-- adds it from New bot, Import). One link per group; sharing again refreshes the snapshot, stopping removes it. The
-- link is read by its token before any account is known, so that read runs in the system scope.
CREATE TABLE shared_teams (
  token text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  group_id text NOT NULL,
  team jsonb NOT NULL,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  UNIQUE (account_id, group_id)
);
ALTER TABLE shared_teams ENABLE ROW LEVEL SECURITY;
CREATE POLICY shared_teams_account ON shared_teams USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
CREATE POLICY shared_teams_system ON shared_teams USING (app_system()) WITH CHECK (app_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON shared_teams TO bots_app;
