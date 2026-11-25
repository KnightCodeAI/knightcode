-- A kept mail's attachments: each one's name, type and size, and its library file id when it was kept.
ALTER TABLE bot_mail ADD COLUMN files jsonb NOT NULL DEFAULT '[]';
