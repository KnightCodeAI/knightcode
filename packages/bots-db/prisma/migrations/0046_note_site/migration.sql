-- A note about how one site works (its host, as the browser shows it): the bot gets it back when it opens the site.
ALTER TABLE notes ADD COLUMN site text;
CREATE INDEX notes_site ON notes (bot_id, site) WHERE site IS NOT NULL;
