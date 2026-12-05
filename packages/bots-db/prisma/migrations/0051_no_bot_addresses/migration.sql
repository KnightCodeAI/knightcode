-- The account's one mail address (its handle) is the only one: bots no longer have addresses of their own. Link
-- codes no longer name a bot, and chats linked to one bot before are shared by all the account's bots again (the
-- owner can pin one in Settings).

DROP TABLE bot_addresses;

ALTER TABLE link_codes DROP COLUMN bot_id;

UPDATE channel_links SET bot_id = NULL, last_bot_id = NULL, last_routed_at = NULL WHERE bot_id IS NOT NULL;
