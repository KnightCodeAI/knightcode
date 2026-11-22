-- Teaching a task by showing it (spec section 18): the owner's demonstration on the bot's control screen, recorded step
-- by step (the input event, a screenshot and the page's element snapshot) until the owner stops it and the bot drafts
-- a skill. One session at a time per bot; the recording is deleted once its draft is saved or discarded. Protected
-- input is never stored. The Worker's per-bot teach_sessions and teach_steps tables, each row with its account.
-- `typing` is text the owner has typed since the last step, which the screen (in any process) keeps here so stopping
-- records it as the last step.
CREATE TABLE teach_sessions (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  bot_id text NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
  goal text NOT NULL,
  started_at bigint NOT NULL,
  stopped boolean NOT NULL DEFAULT false,
  typing text NOT NULL DEFAULT ''
);
CREATE INDEX teach_sessions_by_bot ON teach_sessions (bot_id);
ALTER TABLE teach_sessions ENABLE ROW LEVEL SECURITY;
CREATE POLICY teach_sessions_account ON teach_sessions USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
CREATE POLICY teach_sessions_system ON teach_sessions USING (app_system()) WITH CHECK (app_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON teach_sessions TO bots_app;

CREATE TABLE teach_steps (
  session_id text NOT NULL REFERENCES teach_sessions (id) ON DELETE CASCADE,
  idx integer NOT NULL,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  event jsonb NOT NULL,
  screenshot text,
  snapshot text,
  at bigint NOT NULL,
  PRIMARY KEY (session_id, idx)
);
ALTER TABLE teach_steps ENABLE ROW LEVEL SECURITY;
CREATE POLICY teach_steps_account ON teach_steps USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
CREATE POLICY teach_steps_system ON teach_steps USING (app_system()) WITH CHECK (app_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON teach_steps TO bots_app;
