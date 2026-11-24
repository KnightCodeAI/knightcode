-- Nudges (automatic preparation): a bot with preparation on reads its sources in a separate read-only conversation and
-- saves prepared work per matter; the server decides when a matter may nudge the owner. Learned from the reference project's proactivity
-- engine (proactive_issues, proactive_closures, proactive_sources, proactive_evidence), keyed per bot. A check is one
-- observer run (The reference project's turn). The suggestions it replaces are dropped.

DROP TABLE suggestions_made;
DROP TABLE suggestions_dismissed;

-- One matter of prepared work, identified by its stable key and primary record.
CREATE TABLE nudge_matters (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  bot_id text NOT NULL,
  identity text NOT NULL,
  proposal jsonb NOT NULL,
  sources jsonb NOT NULL,
  state text NOT NULL DEFAULT 'open',
  next_check timestamptz,
  snoozed_until timestamptz,
  notified_at timestamptz,
  notified_versions text,
  pending_delivery text,
  notified_deadline timestamptz,
  entry_id text,
  feedback text,
  policy text NOT NULL,
  claimed_check text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (bot_id, identity)
);
CREATE INDEX nudge_matters_due ON nudge_matters (bot_id, next_check) WHERE state IN ('open', 'offered');

-- Closed matters past 30 days: their drafts are gone, their closed state stays so dismissed work does not come back.
CREATE TABLE nudge_closures (
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  bot_id text NOT NULL,
  identity text NOT NULL,
  state text NOT NULL,
  matter_key text NOT NULL,
  primary_record jsonb NOT NULL,
  sources jsonb NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (bot_id, identity)
);

-- Each source's scan progress, change token, pending signals and coverage.
CREATE TABLE nudge_sources (
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  bot_id text NOT NULL,
  source_id text NOT NULL,
  label text NOT NULL,
  checked_at timestamptz,
  status text NOT NULL,
  revision text NOT NULL,
  policy text,
  cursor text,
  scan_since timestamptz,
  scan_started timestamptz,
  complete_at timestamptz,
  next_poll timestamptz,
  change_token text,
  failures integer NOT NULL DEFAULT 0,
  signal_version bigint NOT NULL DEFAULT 0,
  inspected_signal bigint NOT NULL DEFAULT 0,
  claimed_signal bigint NOT NULL DEFAULT 0,
  scan_policy text,
  scan_token text,
  scan_signal bigint,
  claimed_policy text,
  claimed_token text,
  claimed_check text,
  scan_check text,
  scan_checkpoint jsonb,
  events jsonb NOT NULL DEFAULT '[]',
  reads jsonb NOT NULL DEFAULT '[]',
  reads_check text,
  PRIMARY KEY (bot_id, source_id)
);

-- The last version of each record a check read: what saving and the code-only change check compare against.
CREATE TABLE nudge_evidence (
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  bot_id text NOT NULL,
  source_id text NOT NULL,
  resource_id text NOT NULL,
  source_revision text NOT NULL,
  version text NOT NULL,
  available boolean,
  url text,
  retry_after timestamptz,
  attempts integer NOT NULL DEFAULT 0,
  checked_at timestamptz NOT NULL DEFAULT now(),
  check_id text NOT NULL,
  screen_policy text,
  PRIMARY KEY (bot_id, source_id, resource_id)
);

-- One observer run and how it ended.
CREATE TABLE nudge_checks (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  bot_id text NOT NULL,
  status text NOT NULL,
  -- The rules it started under: a check may not save once they change.
  policy text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX nudge_checks_by_bot ON nudge_checks (bot_id, created_at DESC);

-- The monthly preparation allowance: what requests reserved and what they cost, in US dollars.
CREATE TABLE nudge_spend (
  account_id text NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  month text NOT NULL,
  reserved numeric NOT NULL DEFAULT 0,
  spent numeric NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, month)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['nudge_matters', 'nudge_closures', 'nudge_sources', 'nudge_evidence', 'nudge_checks', 'nudge_spend'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (account_id = app_account_id()) WITH CHECK (account_id = app_account_id())', t || '_account', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (app_system()) WITH CHECK (app_system())', t || '_system', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO bots_app', t);
  END LOOP;
END $$;
