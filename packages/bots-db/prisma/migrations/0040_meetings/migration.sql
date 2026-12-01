-- Meetings a bot joins as a note-taker. `id` is the approved action's id (a resent join finds its row); `provider_id`
-- the meeting-bot service's id for its bot in the call, which its webhook names (so that lookup runs in the system
-- scope); `transcript_file` the transcript kept in the bot's files once the call ended.
CREATE TABLE meetings (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  bot_id text NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
  provider_id text UNIQUE,
  url text NOT NULL,
  title text NOT NULL,
  -- joining | waiting | in_call | ended | done | failed
  status text NOT NULL DEFAULT 'joining',
  join_at bigint,
  note text,
  transcript_file text,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
CREATE INDEX meetings_by_bot ON meetings (bot_id, created_at);
ALTER TABLE meetings ENABLE ROW LEVEL SECURITY;
CREATE POLICY meetings_account ON meetings USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
CREATE POLICY meetings_system ON meetings USING (app_system()) WITH CHECK (app_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON meetings TO bots_app;
