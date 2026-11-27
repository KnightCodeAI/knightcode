-- How a routine ends, beside what starts it. `ends_at`: no run starts after this time, and the routine turns itself off.
-- `until_text`: an outcome in the owner's words; the bot ends the routine once it is reached. `tell_only`: its runs
-- only report what they found, and every action asks the owner. `ended`: why it ended, shown in the list.
ALTER TABLE routines
  ADD COLUMN ends_at bigint,
  ADD COLUMN until_text text,
  ADD COLUMN tell_only boolean NOT NULL DEFAULT false,
  ADD COLUMN ended text;
