-- What a routine does when its time comes while the bot is busy: 'wait' behind the work under way (handed to it after
-- five minutes), or run beside it in a conversation of its own (null, the default, is beside).
ALTER TABLE routines ADD COLUMN when_busy text;
