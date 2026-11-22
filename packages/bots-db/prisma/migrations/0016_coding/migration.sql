-- Coding runs (node-runtime.md section 11.13): the Worker's per-bot coding_runs table, each row with its account and
-- bot. A run is live from start until it opens a pull request, finds nothing to change, fails or is stopped.
CREATE TABLE coding_runs (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  bot_id text NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
  card_id text NOT NULL,
  repo text NOT NULL,
  base text NOT NULL,
  branch text NOT NULL,
  task text NOT NULL,
  provider text NOT NULL,
  title text,
  lease_id text,
  state text NOT NULL,
  started_at bigint NOT NULL
);
CREATE INDEX coding_runs_by_bot ON coding_runs (bot_id, started_at);
ALTER TABLE coding_runs ENABLE ROW LEVEL SECURITY;
CREATE POLICY coding_runs_account ON coding_runs USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
CREATE POLICY coding_runs_system ON coding_runs USING (app_system()) WITH CHECK (app_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON coding_runs TO bots_app;
