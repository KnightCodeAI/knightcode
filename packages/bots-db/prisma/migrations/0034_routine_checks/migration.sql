-- What a routine's latest run checked (a price, a count, a status), with where it came from and when, so the next run
-- compares with a saved value instead of what the chat still remembers.
ALTER TABLE routines ADD COLUMN last_check jsonb;
