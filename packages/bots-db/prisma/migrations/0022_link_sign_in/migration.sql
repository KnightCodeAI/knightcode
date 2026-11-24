-- Linking a second sign-in (GitHub or Google) from account settings: the sign-in started by a signed-in owner names
-- their account, and its callback adds the identity to that account instead of signing in. Empty for a sign-in.
ALTER TABLE oauth_states ADD COLUMN link_account_id text;
