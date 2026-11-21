-- Channels and mail (spec section 10), for node-runtime.md phase 3b. A linked chat routes to one bot of one account;
-- `link_codes` are the codes Settings shows, stored hashed; `slack_teams` names the workspaces an account installed
-- the Slack app in and the owner's own Slack user there. `bot_addresses` routes mail to a bot (never reassigned while
-- the account lives; `seq` orders a bot's addresses as the Worker's rowid did). The mail tables cap mail to people who
-- never wrote first and pause sending after bounces (the Worker's email_* tables). `channel_replies` is the bot
-- object's table of chats waiting on a run's answer, keyed by the input's request id: the submission it became is
-- filled in by whichever process admits it.
-- Webhooks and inbound mail find the account by these rows, so routing reads run in the system scope.

CREATE TABLE channel_links (
  channel text NOT NULL,
  external_chat text NOT NULL,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  bot_id text NOT NULL,
  mode text NOT NULL DEFAULT 'direct',
  created_at bigint NOT NULL,
  PRIMARY KEY (channel, external_chat)
);
CREATE INDEX channel_links_by_account ON channel_links (account_id, created_at);

CREATE TABLE link_codes (
  code_hash text PRIMARY KEY,
  channel text NOT NULL,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  bot_id text NOT NULL,
  expires_at bigint NOT NULL
);

CREATE TABLE slack_teams (
  team_id text NOT NULL,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  owner_user_id text,
  PRIMARY KEY (team_id, account_id)
);

CREATE TABLE bot_addresses (
  address text PRIMARY KEY,
  bot_id text NOT NULL,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  seq bigserial NOT NULL
);
CREATE INDEX bot_addresses_by_bot ON bot_addresses (bot_id, seq);

CREATE TABLE mail_correspondents (
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  address text NOT NULL,
  PRIMARY KEY (account_id, address)
);

CREATE TABLE mail_sends (
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  recipient text NOT NULL,
  day text NOT NULL,
  is_new boolean NOT NULL,
  at bigint NOT NULL
);
CREATE INDEX mail_sends_account_day ON mail_sends (account_id, day);

CREATE TABLE mail_health (
  account_id text PRIMARY KEY REFERENCES accounts (id) ON DELETE CASCADE,
  bounces integer NOT NULL DEFAULT 0,
  sent integer NOT NULL DEFAULT 0,
  paused_until bigint
);

CREATE TABLE channel_replies (
  request_id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  bot_id text NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
  submission_id text,
  -- The run stopped for a card: the chat waits for the answer of the run the owner's answer starts.
  after_card boolean NOT NULL DEFAULT false,
  link jsonb NOT NULL,
  reply_to text,
  refs jsonb,
  subject text,
  created_at bigint NOT NULL
);
CREATE INDEX channel_replies_by_bot ON channel_replies (bot_id, created_at);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['channel_links', 'link_codes', 'slack_teams', 'bot_addresses', 'mail_correspondents', 'mail_sends', 'mail_health', 'channel_replies'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id())', t || '_account', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (app_system()) WITH CHECK (app_system())', t || '_system', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO bots_app', t);
  END LOOP;
END $$;
GRANT USAGE, SELECT ON SEQUENCE bot_addresses_seq_seq TO bots_app;
