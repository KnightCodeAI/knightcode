-- A bot's skill the owner has edited: the bot no longer changes or deletes it without asking.
ALTER TABLE skills ADD COLUMN owner_edited boolean NOT NULL DEFAULT false;
