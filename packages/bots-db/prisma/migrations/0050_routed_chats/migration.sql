-- One connection per chat app per account. A linked chat belongs to the account; `bot_id` pins it to one bot, and
-- without it each message is routed to the bot it is for. `last_bot_id` and `last_routed_at` are the bot the chat was
-- talking to and when, so a quick follow-up stays with it. Link codes no longer name a bot (an old one that does pins
-- the chat it links). Links made before this keep their bot: they stay pinned.
--
-- The account has one mail address (its handle at the mail domain); `mail_routes` keeps which bot each mail it sent
-- or received belongs to, so a reply finds the bot whose mail it answers, and mail from someone a bot wrote with
-- lately goes back to that bot. Webhooks and inbound mail read it before the account is known (system scope).

ALTER TABLE channel_links ALTER COLUMN bot_id DROP NOT NULL;
ALTER TABLE channel_links ADD COLUMN last_bot_id text;
ALTER TABLE channel_links ADD COLUMN last_routed_at bigint;

ALTER TABLE link_codes ALTER COLUMN bot_id DROP NOT NULL;

CREATE TABLE mail_routes (
  message_id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  bot_id text NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
  correspondent text NOT NULL,
  created_at bigint NOT NULL
);
CREATE INDEX mail_routes_by_correspondent ON mail_routes (account_id, correspondent, created_at);

ALTER TABLE mail_routes ENABLE ROW LEVEL SECURITY;
CREATE POLICY mail_routes_account ON mail_routes USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
CREATE POLICY mail_routes_system ON mail_routes USING (app_system()) WITH CHECK (app_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON mail_routes TO bots_app;
