-- Approvals and actions (spec section 24) and the host's entries in a bot's thread (cards), for node-runtime.md phase
-- 3b. Every outward write is an `actions` row before it is sent; an approval holds the digest of the exact action and is
-- consumed once under a row lock, so two devices answering together, in any processes, allow it once. A delivery
-- claims the action (state `unknown`, `sending_until` set) with a conditional UPDATE before it sends: no other delivery
-- touches it until the send settles or the claim lapses, and an outcome lost mid-send is never sent again blindly.

CREATE TABLE actions (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  bot_id text NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
  intent jsonb NOT NULL,
  approval_id text,
  state text NOT NULL CHECK (state IN ('pending', 'sent', 'confirmed', 'unknown', 'failed')),
  attempts integer NOT NULL DEFAULT 0,
  error text,
  approved_at bigint,
  -- Set while a delivery is sending; after it a crashed send's claim lapses and the outcome is resolved by its adapter.
  sending_until bigint,
  created_at bigint NOT NULL
);
CREATE INDEX actions_by_bot ON actions (bot_id, created_at);

CREATE TABLE approvals (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  bot_id text NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
  action_id text NOT NULL,
  digest text NOT NULL,
  action jsonb NOT NULL,
  policy_version integer NOT NULL,
  expires_at bigint NOT NULL,
  state text NOT NULL CHECK (state IN ('pending', 'allowed', 'denied', 'expired')),
  created_at bigint NOT NULL
);
CREATE INDEX approvals_by_bot ON approvals (bot_id, created_at);

-- Cards and other rows the host writes beside the model's transcript; the live view merges them by time.
CREATE TABLE host_entries (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  bot_id text NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
  created_at bigint NOT NULL,
  entry jsonb NOT NULL
);
CREATE INDEX host_entries_by_bot ON host_entries (bot_id, created_at, id);

-- Whether outside text started or entered a run (spec sections 13 and 24); the first mark's source stays.
CREATE TABLE provenance (
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  bot_id text NOT NULL REFERENCES bots (id) ON DELETE CASCADE,
  run_id text NOT NULL,
  source text NOT NULL,
  marked_at bigint NOT NULL,
  PRIMARY KEY (bot_id, run_id)
);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['actions', 'approvals', 'host_entries', 'provenance']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id())', t || '_account', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (app_system()) WITH CHECK (app_system())', t || '_system', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON actions, approvals, host_entries, provenance TO bots_app;
