-- Group chats and bot-to-bot messages (spec section 11), for node-runtime.md phase 3b: D1's `groups` (renamed
-- `bot_groups`), `group_messages` and `group_turns`, and the bot object's `bot_messages_seen` (a delivery seen before is
-- dropped) and `bot_requests` (a request whose result goes back when the receiving bot's run settles).

CREATE TABLE bot_groups (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  name text NOT NULL,
  lead_bot text NOT NULL,
  members jsonb NOT NULL,
  turn_budget integer NOT NULL,
  created_at bigint NOT NULL
);
CREATE INDEX bot_groups_by_account ON bot_groups (account_id, created_at);

CREATE TABLE group_messages (
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  group_id text NOT NULL REFERENCES bot_groups (id) ON DELETE CASCADE,
  seq integer NOT NULL,
  author text NOT NULL,
  text text NOT NULL,
  at bigint NOT NULL,
  PRIMARY KEY (group_id, seq)
);

CREATE TABLE group_turns (
  turn_id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  group_id text NOT NULL REFERENCES bot_groups (id) ON DELETE CASCADE,
  member text NOT NULL,
  state text NOT NULL,
  issued_at bigint NOT NULL
);
CREATE INDEX group_turns_by_group ON group_turns (group_id, issued_at);

CREATE TABLE bot_messages_seen (
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  bot_id text NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
  id text NOT NULL,
  at bigint NOT NULL,
  PRIMARY KEY (bot_id, id)
);

CREATE TABLE bot_requests (
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  bot_id text NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
  request_id text NOT NULL,
  submission_id text,
  from_bot text NOT NULL,
  message_id text NOT NULL,
  hop integer NOT NULL,
  result_sent boolean NOT NULL DEFAULT false,
  PRIMARY KEY (bot_id, request_id)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['bot_groups', 'group_messages', 'group_turns', 'bot_messages_seen', 'bot_requests'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id())', t || '_account', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (app_system()) WITH CHECK (app_system())', t || '_system', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO bots_app', t);
  END LOOP;
END $$;
