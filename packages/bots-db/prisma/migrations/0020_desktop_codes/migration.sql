-- The desktop app's sign-in (spec section 14): a signed-in browser hands the app a one-time code for the state the app
-- chose, which the app trades for a session within five minutes. Only the code's hash is stored. The trade runs in the
-- system scope, before the app has any session.
CREATE TABLE desktop_codes (
  code_hash text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  state text NOT NULL,
  expires_at bigint NOT NULL
);
ALTER TABLE desktop_codes ENABLE ROW LEVEL SECURITY;
CREATE POLICY desktop_codes_account ON desktop_codes USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id());
CREATE POLICY desktop_codes_system ON desktop_codes USING (app_system()) WITH CHECK (app_system());
GRANT SELECT, INSERT, UPDATE, DELETE ON desktop_codes TO bots_app;
