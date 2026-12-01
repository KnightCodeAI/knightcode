-- Several accounts of one app (a work and a personal Gmail). `extra`: a connection added beside the app's main one,
-- which a reconnect of the main account never supersedes; `label`: what the owner calls the account ("Work"), which
-- a bot names to use it. The main connection is the newest row of the app that is not extra.
ALTER TABLE integration_accounts
  ADD COLUMN extra boolean NOT NULL DEFAULT false,
  ADD COLUMN label text;
-- An extra account's own state: 'pending' until its sign-in completes, 'reconnect' once it ended.
ALTER TABLE integration_accounts ADD COLUMN status text NOT NULL DEFAULT 'connected';
