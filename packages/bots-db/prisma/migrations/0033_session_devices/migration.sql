-- Where each sign-in is, so the owner can see their signed-in devices and sign one out. `user_agent`: the browser or
-- app that signed in, as it named itself. `last_seen_at`: its latest use, kept to the hour.
ALTER TABLE sessions
  ADD COLUMN user_agent text,
  ADD COLUMN last_seen_at bigint;
