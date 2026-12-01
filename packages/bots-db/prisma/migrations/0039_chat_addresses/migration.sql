-- Where a reply to a chat app's chat goes, as that app last said: a Discord user's DM channel, a Teams conversation's
-- service address, a Google Chat space. Written by the webhook or gateway that heard the chat and read by whichever
-- process sends to it, so it lives in the system scope (a chat is found before its account is known).
CREATE TABLE chat_addresses (
  channel text NOT NULL,
  external_chat text NOT NULL,
  address jsonb NOT NULL,
  updated_at bigint NOT NULL,
  PRIMARY KEY (channel, external_chat)
);
ALTER TABLE chat_addresses ENABLE ROW LEVEL SECURITY;
CREATE POLICY chat_addresses_system ON chat_addresses USING (app_system()) WITH CHECK (app_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON chat_addresses TO bots_app;
