-- Each bot's mailbox: every mail to its address is kept here, read with read_email and removed with delete_email.
-- Only the owner's mail, a reply from someone the account's bots wrote to, or a matching email routine starts the bot;
-- other mail only waits here. `message_id` makes a redelivered mail one row. Times are epoch milliseconds.

CREATE TABLE bot_mail (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  bot_id text NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
  sender text NOT NULL,
  subject text NOT NULL,
  text text NOT NULL,
  message_id text,
  started boolean NOT NULL,
  received_at bigint NOT NULL,
  UNIQUE (bot_id, message_id)
);
CREATE INDEX bot_mail_by_bot ON bot_mail (bot_id, received_at);

ALTER TABLE bot_mail ENABLE ROW LEVEL SECURITY;
CREATE POLICY bot_mail_account ON bot_mail USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
CREATE POLICY bot_mail_system ON bot_mail USING (app_system()) WITH CHECK (app_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON bot_mail TO bots_app;
