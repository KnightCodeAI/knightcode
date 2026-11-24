-- A note's last day, after which the bot no longer sees it, and notes let go (forgotten by the bot, merged,
-- contradicted, duplicated or ended): kept 30 days so the owner can bring them back.
ALTER TABLE notes ADD COLUMN ends_on text;
ALTER TABLE notes ADD COLUMN archived_at bigint;
ALTER TABLE notes ADD COLUMN archived_reason text;
