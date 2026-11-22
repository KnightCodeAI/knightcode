-- Computers (node-runtime.md section 11.14): the Worker's ComputerObject tables, each row with its account and the
-- computer's name (the account's shared computer is named by the account id, a bot's own by the account and the bot;
-- bots-core's computers/identity.ts). `leases` became `computer_holds`: `leases` is bots-db's lease primitive.

-- The computer's own values: its state, why it stopped, its block of time, its provider's handle, its setup script.
CREATE TABLE computer_meta (
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  computer text NOT NULL,
  key text NOT NULL,
  value text NOT NULL,
  PRIMARY KEY (computer, key)
);
-- A hold per bot run, the owner in control and each screen in view; one not renewed lapses.
CREATE TABLE computer_holds (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  computer text NOT NULL,
  bot_id text NOT NULL,
  kind text NOT NULL,
  expires_at bigint NOT NULL
);
CREATE INDEX computer_holds_by_computer ON computer_holds (computer, expires_at);
-- Screen URLs issued, by their nonce, so one can be revoked.
CREATE TABLE computer_screens (
  nonce text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  computer text NOT NULL,
  bot_id text NOT NULL,
  revoked boolean NOT NULL DEFAULT false
);
-- The save coordinator's generations (one leased at a time, fenced by a newer one) and the snapshots taken after them.
CREATE TABLE computer_saves (
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  computer text NOT NULL,
  generation integer NOT NULL,
  job text NOT NULL,
  state text NOT NULL,
  completed_at bigint,
  PRIMARY KEY (computer, generation)
);
CREATE TABLE computer_snapshots (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  computer text NOT NULL,
  generation integer NOT NULL,
  created_at bigint NOT NULL,
  used_at bigint NOT NULL
);
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['computer_meta', 'computer_holds', 'computer_screens', 'computer_saves', 'computer_snapshots'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id())', t || '_account', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (app_system()) WITH CHECK (app_system())', t || '_system', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO bots_app', t);
  END LOOP;
END $$;
