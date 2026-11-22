-- Billing and payments (node-runtime.md section 11.12). The Worker's UserObject tables (balance, reservations, grants,
-- usage, spend_limits, purchases, bank_links) and D1's billing_journal, each row with its account. The journal is
-- written in the same transaction as the change it records (the Worker's outbox existed only to copy it to D1).
-- Passkeys are here because a purchase is confirmed with one; registering them arrives with the account topic.

-- One row per account: its credits (cents of cost), what it spent this month, and its monthly spending limit.
CREATE TABLE balances (
  account_id text PRIMARY KEY REFERENCES accounts (id) ON DELETE CASCADE,
  credits integer NOT NULL DEFAULT 0,
  spent integer NOT NULL DEFAULT 0,
  month text NOT NULL,
  spend_limit integer
);
CREATE TABLE reservations (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  kind text NOT NULL,
  units integer NOT NULL,
  cents integer NOT NULL,
  state text NOT NULL,
  used integer,
  created_at bigint NOT NULL
);
CREATE INDEX reservations_open ON reservations (account_id, state);
-- Credit added or taken back, once per key (a payment, an invoice, a refund).
CREATE TABLE credit_grants (
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  key text NOT NULL,
  cents integer NOT NULL,
  at bigint NOT NULL,
  PRIMARY KEY (account_id, key)
);
CREATE TABLE billing_journal (
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  entry_key text NOT NULL,
  kind text NOT NULL,
  cents integer NOT NULL,
  ref text NOT NULL,
  created_at bigint NOT NULL,
  PRIMARY KEY (account_id, entry_key)
);
-- What each run spent, per model, from the providers' usage reports.
CREATE TABLE usage (
  id bigserial PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  bot_id text NOT NULL,
  routine_id text,
  model text NOT NULL,
  input integer NOT NULL,
  output integer NOT NULL,
  cost double precision NOT NULL,
  at bigint NOT NULL
);
CREATE INDEX usage_by_account ON usage (account_id, at);
CREATE TABLE spend_limits (
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  bot_id text PRIMARY KEY,
  per_purchase integer NOT NULL,
  per_month integer NOT NULL
);
CREATE TABLE purchases (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  bot_id text NOT NULL,
  merchant text NOT NULL,
  amount integer NOT NULL,
  currency text NOT NULL,
  item text NOT NULL,
  approval_id text,
  at bigint NOT NULL
);
CREATE INDEX purchases_by_bot ON purchases (bot_id, at);
-- A linked bank (one Plaid item): its access token sealed with the account's data key, the accounts it pays for each
-- month, when the next month is due, and since when a month went unpaid.
CREATE TABLE bank_links (
  item_id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  sealed_token text NOT NULL,
  accounts integer NOT NULL,
  renews_at bigint NOT NULL,
  unpaid_since bigint
);
CREATE INDEX bank_links_due ON bank_links (renews_at);
CREATE TABLE passkeys (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  public_key bytea NOT NULL,
  counter bigint NOT NULL,
  transports text,
  name text,
  created_at bigint NOT NULL
);
CREATE INDEX passkeys_by_account ON passkeys (account_id);
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['balances', 'reservations', 'credit_grants', 'billing_journal', 'usage', 'spend_limits', 'purchases', 'bank_links', 'passkeys'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id())', t || '_account', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (app_system()) WITH CHECK (app_system())', t || '_system', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO bots_app', t);
  END LOOP;
END $$;
GRANT USAGE, SELECT ON SEQUENCE usage_id_seq TO bots_app;
