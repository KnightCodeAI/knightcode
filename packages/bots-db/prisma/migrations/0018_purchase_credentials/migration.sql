-- A purchase's credential, as its payments provider named it when it was issued. The card itself is never stored: the
-- process that types it into a checkout fetches it from the provider by this id, whichever process issued it.
ALTER TABLE purchases ADD COLUMN credential_id text;
