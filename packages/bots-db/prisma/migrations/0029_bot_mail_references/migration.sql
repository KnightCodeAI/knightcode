-- A kept mail's References chain (space-separated Message-IDs), so send_email's reply to it keeps the whole thread.
ALTER TABLE bot_mail ADD COLUMN refs text NOT NULL DEFAULT '';
