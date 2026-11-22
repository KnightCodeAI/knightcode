-- A passkey ceremony's challenge (spec section 21), spent once within five minutes: a registration's carries the
-- signed-in account it was issued to; a sign-in's carries none, since no account is known yet. The ceremonies run in the
-- system scope; an account sees only its own registrations' challenges.
CREATE TABLE passkey_challenges (
  challenge text PRIMARY KEY,
  account_id text REFERENCES accounts (id) ON DELETE CASCADE,
  expires_at bigint NOT NULL
);
ALTER TABLE passkey_challenges ENABLE ROW LEVEL SECURITY;
CREATE POLICY passkey_challenges_account ON passkey_challenges USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
CREATE POLICY passkey_challenges_system ON passkey_challenges USING (app_system()) WITH CHECK (app_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON passkey_challenges TO bots_app;
