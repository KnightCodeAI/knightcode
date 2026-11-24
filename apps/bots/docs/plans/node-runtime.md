# Node runtime: KnightCode Bots on Node and Postgres

Status: phase 0 done; the owner's decisions of 2026-11-20 are in section 7
Date: 2026-11-20
Branch: `feat/bots-node-runtime` (worktree `kc-worktrees/kc-bots-node`),
from `feat/bots-mvp` at `dd5ad5889`

**Goal:** Run the KnightCode Bots server as Node services on Postgres and
S3-compatible storage, shipped as one Docker image: `bots-api` (HTTP, sockets,
webhooks, the web app) and `bots-worker` (jobs, timers, recovery), plus a
`migrate` step. The UI, the HTTP routes, the socket frames and the
`packages/bots-protocol` contracts do not change. The Cloudflare Worker in
`apps/bots` keeps building, passing its tests and serving Cloudflare staging
until phase 8, because it is what the new stack is compared against.

**Architecture:** Plain logic is copied from `apps/bots/src` into
`packages/bots-core/src/<topic>` with only its edges changed (storage, calls to
another object, `env`, alarms). The three Durable Objects are the one real
rewrite: what they gave by being objects (one instance per id, serialized
input, alarms, hibernating sockets, RPC between objects) becomes Postgres
leases, graphile-worker jobs, transactions and a `LISTEN/NOTIFY` fanout.
Section 4 lists every such place with its file, line and replacement.

This document is the phase 0 deliverable of the migration handoff, which is
kept outside the repository. Its decisions, stack, layout, runtime rules and
phases are fixed there; this document records what the code says about them.

## 0. Mandatory reading

- `apps/bots/docs/design.md` sections 3, 7, 13, 15, 17 and 24.
- `apps/bots/src/worker.ts` (every entry point: `fetch`, `queue`, `email`,
  `scheduled`; the request order in `handle()` at lines ~510-607).
- `packages/bots-protocol/src/api.ts`: `ROUTES` (line 122), `createApiClient`
  (~1041), `matchRoute` (~1095), `queryToRequest` (~1126).
- `packages/bots-protocol/src/frames.ts` (the whole file, 122 lines).
- `apps/bots/src/bot/bot-object.ts` constructor (lines 240-380), `#arm`
  (~414-436), `alarm` and the socket handlers (4023-4171);
  `apps/bots/src/user/user-object.ts` constructor and `alarm` (186-431);
  `apps/bots/src/computer/computer-object.ts` constructor, leases and `alarm`
  (59-475), the screen proxy (614-773), `maintain` (819-826).
- `apps/bots/src/user/hub.ts`, `apps/bots/src/desktop/link.ts`,
  `apps/bots/src/bot/socket.ts` (the three socket endpoints).
- `apps/bots/src/bot/host-sql.ts` (why host writes queue behind the harness).
- `packages/durable/src/types.ts` `Storage` (line 1328) and its doc comments;
  `packages/durable/src/storage/sqlite/storage.ts`, `schema.ts`,
  `migrations.ts`; `packages/durable/src/testing/storage-conformance.ts`
  (25 cases) and `runner.ts` (`registerStorageConformance`);
  `packages/durable/README.md` line ~883 ("One process owns a storage at a
  time; there is no cross-process locking").
- `packages/chord/src/sqlite/database.ts` (`SqliteExecutor`, 41 lines).
- `apps/bots/vitest.config.ts` and `apps/bots/test/emulators.ts`: the bindings
  the Workers pool fakes are the list the Node test setup must provide.

## 1. Baseline (measured 2026-11-20 on `dd5ad5889`)

Windows 11, Node 24.22.1, Bun, home Wi-Fi. Logs are kept outside the
repository in `kc-worktrees/kc-bots-node-logs/`.

### 1.1 `apps/bots` vitest (Workers pool), three full runs

| Run | Passed | Failed | Duration | Failures |
|---|---|---|---|---|
| 1 | 406/411 | 5 | 167 s | channels (Telegram answer after an in-app card); computer x2 (a no to the computer card reaches the bot; side-by-side computer steps ask with one card); local-models (home model server through the desktop app); stuck-run (reminder said once) |
| 2 | 409/411 | 2 | 136 s | channels (same); local-models (same) |
| 3 | 410/411 | 1 | 134 s | channels (same) |

The four failing files run alone pass (59/59). Every failure is a timeout or a
wait that expired under the full parallel run:

- `test/channels.test.ts:100`, the known flake: failed in 3 of 3 runs.
- `test/local-models.test.ts:104`, a 10 s wait for the model's streamed reply
  through the emulated desktop link: failed in 2 of 3 runs. This is a second
  regular flake, not only the one the handoff names.
- `test/computer.test.ts:375` and `:401`, `test/stuck-run.test.ts:37`:
  failed once each.

Rule for later phases: a failure on this list counts as a baseline flake only
when the same test also passes alone; anything else is a regression.

### 1.2 Package suites

- `packages/bots-protocol`: 64/64.
- `packages/bots-ui`: 123/123.

### 1.3 Browser suite, fake backend (`apps/bots/web`, project `ui`)

129 passed, 23 skipped (real-backend-only), 3 failed, 58 s. Rerun of the three
files: the same 3 fail.

| Test | Cause |
|---|---|
| `chat.e2e.ts:4` `composer-streaming.png` (19 px) | the composer change committed in `dd5ad5889` (icon boxes, ghost history button); its screenshot baselines were not updated |
| `mobile.e2e.ts:7` `phone-chat.png` (18 px) | same commit |
| `conversation-avatars.e2e.ts:20` (`.kb-group-avatar__profile` not found in Group details) | fails on `6991ff9dc` too: older than the composer change |

Proved by restoring `Composer.tsx` and `chat.css` from `6991ff9dc`: the first
two pass, the third still fails. All three are UI-side (out of scope here);
section 7.4 records them as baseline failures.

## 2. What the server is today (measured)

- `apps/bots/src`: 158 files, 23,971 lines, 29 folders. 37 files use object
  storage; 36 use D1 (155 `prepare` calls, 9 `batch`); 5 use R2; 27 hold a
  stub of another object (62 lines); 3 set alarms (11 `setAlarm` lines); 5
  accept sockets; 4 import a Cloudflare-only module. 82 files touch none of
  these and copy over unchanged except for imports.
- Objects: `BotObject` 88 members (62 async), `UserObject` 179 (74 async),
  `ComputerObject` 29 (22 async). Section 6 lists every one.
- Tables: 57 in the objects' SQLite (two FTS5), 27 in D1 (12 migrations).
  Section 5 maps every one.
- Routes: 181 in `ROUTES`, every one with a handler (`src/api/*.ts`, plus six in
  `worker.ts`'s `CORE_HANDLERS`). Section 8 assigns every one a topic.
- Files over 1,000 lines that move: `bot/bot-object.ts` (4,171) and
  `user/user-object.ts` (2,284). Both are split by topic; neither goes to the
  allowlist whole.

Edges per folder (a file counts once per kind; `plain` touches no Workers
edge):

| Folder | files | lines | plain | objSql | d1 | r2 | stub | alarm | ws | envRead | cf |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `(root)` | 3 | 778 | 1 | 0 | 2 | 2 | 1 | 0 | 0 | 2 | 0 |
| `account` | 2 | 157 | 0 | 0 | 2 | 1 | 2 | 0 | 0 | 2 | 0 |
| `api` | 8 | 969 | 0 | 0 | 5 | 0 | 8 | 0 | 0 | 4 | 0 |
| `auth` | 8 | 653 | 2 | 0 | 6 | 0 | 1 | 0 | 0 | 3 | 0 |
| `billing` | 5 | 317 | 4 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `bot` | 17 | 5380 | 9 | 6 | 1 | 0 | 3 | 1 | 1 | 3 | 2 |
| `channels` | 8 | 795 | 3 | 0 | 4 | 0 | 2 | 0 | 0 | 4 | 0 |
| `charts` | 2 | 246 | 2 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `coding` | 5 | 515 | 2 | 1 | 1 | 0 | 1 | 0 | 0 | 3 | 0 |
| `computer` | 14 | 2565 | 11 | 2 | 1 | 0 | 1 | 1 | 2 | 1 | 1 |
| `connectors` | 11 | 1611 | 8 | 1 | 2 | 0 | 1 | 0 | 0 | 1 | 0 |
| `crypto` | 2 | 178 | 2 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `delivery` | 1 | 46 | 0 | 1 | 0 | 0 | 1 | 0 | 0 | 1 | 0 |
| `desktop` | 2 | 310 | 1 | 0 | 0 | 0 | 0 | 0 | 1 | 0 | 0 |
| `dev` | 2 | 95 | 1 | 0 | 1 | 0 | 1 | 0 | 0 | 2 | 0 |
| `finance` | 1 | 117 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `inbox` | 3 | 251 | 1 | 2 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `memory` | 13 | 1095 | 8 | 5 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `pages` | 2 | 274 | 1 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `payments` | 2 | 195 | 1 | 1 | 1 | 0 | 0 | 0 | 0 | 2 | 0 |
| `push` | 2 | 190 | 1 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `recipes` | 1 | 74 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `routines` | 9 | 1105 | 4 | 1 | 5 | 0 | 3 | 0 | 0 | 4 | 0 |
| `skills` | 5 | 651 | 2 | 3 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `team` | 5 | 529 | 3 | 0 | 2 | 0 | 0 | 0 | 0 | 0 | 0 |
| `templates` | 1 | 12 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `tools` | 7 | 1055 | 6 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `types` | 2 | 43 | 2 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `user` | 13 | 3501 | 2 | 10 | 3 | 2 | 2 | 1 | 1 | 2 | 1 |
| `vault` | 2 | 264 | 2 | 0 | 0 | 0 | 0 | 0 | 0 | 2 | 0 |
| total | 158 | 23971 | 82 | 37 | 36 | 5 | 27 | 3 | 5 | 36 | 4 |

## 3. Carry-over check (the handoff's "Reuse first" table)

| Today | Goes to | Measured edge | Result |
|---|---|---|---|
| `packages/bots-protocol`, `bots-ui`, `apps/bots/web` | unchanged | none | unchanged; only `web/vite.config.ts`'s proxy target (`BOTS_API_URL`) may change |
| `@knightcode/durable`, `chord`, `env`, `mcp`, `ai`, `schema` | unchanged | `durable/storage/sqlite/cloudflare.ts`, `chord/sqlite/cloudflare.ts` only | add `durable/src/storage/postgres` (section 9.1); nothing else changes |
| `bot/actions.ts`, `approvals.ts`, `provenance.ts` | `bots-core/src/actions`, `approvals`, `runs` | `SqlStorage` (tables `actions`, `approvals`, `provenance`) | carry; queries become Postgres |
| `bot/policy.ts`, `grants.ts`, `failure-text.ts`, `model-reply.ts`, `reply-context.ts` | `bots-core/src/approvals`, `runs` | none (`@knightcode/ai` types only) | copy unchanged |
| `bot/action-tools.ts` | `bots-core/src/actions` | runtime `defineTool` from `@knightcode/durable` | carry; needs the import-rule answer in section 7.2 |
| `memory/*` (13 files) | `bots-core/src/memory` | 5 use `SqlStorage`; FTS5 in `notes.ts:77` and `history-tools.ts:72`; runtime `@knightcode/chord/context` in 2 | carry; FTS5 becomes `tsvector` + GIN; bm25 ranking becomes `ts_rank_cd` (test `recall-evals` must keep passing) |
| `skills/*` (5), `recipes/*`, `templates/*` | `bots-core/src/skills`, `bots` | 3 use `SqlStorage` (`skills`, `skill_files`, `teach_*`) | carry |
| `routines/*` (9) | `bots-core/src/routines` + event providers | `routines.ts` object SQL and D1; 5 use D1 (`routine_triggers`); 3 hold stubs | carry; alarms become `bot-alarm`; `watch.ts` has no caller today (not built) and stays unbuilt |
| `channels/*` (8) | `bots-core/src/channels`, `providers/messaging/*`, `providers/email/*` | 4 use D1; `email.ts` uses the `send_email` binding | carry; mail goes behind the mail port |
| `connectors/*` (13) | `bots-core/src/connectors`, `providers/integration/{composio,mcp}` | `plugin-indexer.ts` and `composio-tools.ts` use D1; `mcp-servers.ts` object SQL; `guarded-fetch.ts` none | carry; the daily cron becomes a graphile crontab entry |
| `computer/*` (14) | `bots-core/src/computers`, `providers/computer/e2b` | `computer-object.ts` (object); `cloudflare.ts` (deleted in phase 4); `bridged.ts`/`provider.ts` use `WebSocketPair`/`response.webSocket` | carry; Worker sockets become `ws`; streams stay web streams (Node 24 has them) |
| `crypto/*`, `vault/*`, `user/vault.ts`, `user/credentials.ts` | `bots-adapters/src/secrets`, `bots-core/src/vault` | `SqlStorage`; KEK from Secrets Store (`env.ts:getKek`) | carry; KEK from `ENCRYPTION_KEY` |
| `billing/*` (5), `payments/*` (2), `finance/plaid.ts` | `bots-core/src/billing`, `payments` + providers | `usage.ts` and `spend-approvals.ts` SQL; the rest none | carry; `user/journal.ts`'s outbox to D1 goes away (section 5.3) |
| `pages/*`, `charts/*`, `inbox/*`, `team/*`, `push/*`, `auth/*`, `account/*`, `coding/*`, `desktop/*`, `tools/*` | their topics + providers | see the edges table | carry; `coding/run-script.ts`, `run-token.ts`, `routes.ts` unchanged apart from `env` reads; `APP_ORIGIN` kept |
| `src/api/*` (8), routing in `worker.ts` | `apps/bots-api` | every handler takes `env` and calls object stubs | handlers carry; each stub call becomes a `bots-core` call |
| `bot-object.ts`, `user-object.ts`, `computer-object.ts` | split across topics (section 6) | everything | the rewrite (section 4) |
| `test/*` (411 tests, 78 files) | a Node vitest project | section 10 | copied; none weakened |

## 4. Where the code relies on Durable Object behaviour

Each row is a place in the code, what the object gave it, and the mechanism
that replaces it. Lines are on `dd5ad5889`.

### 4.1 One instance per id

| Where | What depends on it | Replacement |
|---|---|---|
| Every stub: `worker.ts:527,532,538,605`, `api/http.ts` (`userOf`, `botOf`), 62 lines in 21 files | A call reaches the one live instance for that bot, account or computer | A direct `bots-core` call in the calling process, reading and writing Postgres in a transaction |
| `bot-object.ts:340-378` (harness open, tool install, arm, resume) | Only one harness per bot writes its storage | `withLease(prisma, "bot:<id>")`: the process holding the lease opens the harness, others do not. Durable itself requires this (README: one process owns a storage) |
| `bot-object.ts:267` `#deliveries` | One delivery of an action at a time | Same map inside the lease holder; the action row is updated `WHERE state = 'pending'` so a second process cannot double-send |
| `bot-object.ts:270` `#purchaseCredentials` (never stored, by design) | A single-use card lives only in memory | Unchanged: held by the lease holder. A process lost between approval and fill loses it, exactly as an evicted object does today; the bot asks again |
| `bot-object.ts:272,274,2003` `#vaultResults`, `#composioResults`, `#codingStarted` | The waiting call and the delivery run in one instance | Unchanged inside the lease holder (the call and its delivery run under the same lease) |
| `bot-object.ts:258-262` `#lease`, `#computerEnv` | One computer hold and one shell per bot | Held by the lease holder; the hold itself is a `computer_holds` row (section 5) |
| `user/credentials.ts:25` `#chains` (one refresh per provider) | OAuth refresh tokens rotate: two refreshes at once log the owner out (design section 4) | `withLease(prisma, "credential:<account>:<provider>")` around `modify`, re-reading the row inside it |
| `user/balance.ts` reserve/settle | Serialized balance changes | One transaction per change with `SELECT ... FOR UPDATE` on the account's `balances` row |
| `user-object.ts:253-266` `#key()` | The first stored data key wins | Unchanged pattern: `INSERT ... ON CONFLICT DO NOTHING`, then read back |
| `user/sign-in.ts:30` `#attempts` (a device-code login waiting for the page's answer) | The page's poll and answer reach the instance running the login | The login runs in one `bots-api` process under `sign-in:<account>:<provider>`; its state is a row any replica reads; an answer is passed with `NOTIFY` on that key. With one replica this is the same as today |
| `computer-object.ts:201,249` `#starting` | One start or reconnect at a time | `withLease(prisma, "computer:<name>")` around start, stop, sleep and maintenance |
| `computer-object.ts:491-492` `#liveScreens`, `#liveTransports` | Live connections renew their holds from the alarm | Held by the process that has the connection; it renews its own `computer_holds` rows on a timer while the connection is open |
| `computer-object.ts:779,807,809` `#recording`, `#screens`, `#screenModules` | Screens and teaching run where the screen proxy runs | The screen proxy runs in `bots-api`; these stay in memory in that process; revocation is a `NOTIFY` on `computer:<name>` that every process acts on |
| `user/hub.ts:22,108` `#upstreams`, `#running` | The hub's sockets to bot objects; one group run at a time | Upstreams disappear (the fanout replaces them, 4.4); a group run takes `withLease(prisma, "group:<id>")` |
| `desktop/link.ts:45-46` `#pending`, `#tunnels` | Commands and tunnels to the one desktop socket | Section 7.3: the desktop socket lives in one `bots-api` process; other processes reach it through Postgres |
| `user-object.ts:856` `#probing` | Probe dedupe | In-process; harmless across replicas (it only limits repeated probes) |

### 4.2 Serialized input and `blockConcurrencyWhile`

| Where | What it guards | Replacement |
|---|---|---|
| `bot-object.ts:340` | Nothing reaches the bot until the harness is open, tools are installed and the alarm is armed | Lease acquisition does the same steps before the holder accepts work; work for a bot without a holder starts by taking the lease (`wakeRun`) |
| `user-object.ts:192` | Tables exist; a pending journal copy is armed | Tables come from migrations; the journal copy is gone (5.3) |
| `computer-object.ts:106` | Container inactivity timeout | Deleted with the Cloudflare Containers provider (phase 4) |
| Implicit input gate on every object (one event at a time between awaits) and `bot/host-sql.ts` (host writes queued behind the harness's transactions) | No interleaving inside one object's SQLite | Each host write is its own Postgres transaction (as `host-sql.ts` already requires); the harness's commits are its own transactions in `storage/postgres`. Nothing needs to be atomic across the two, which `host-sql.ts` documents |
| Implicit output gate (a reply is held until its writes are durable) | Clients never see a state that is then lost | Publish (`NOTIFY`, socket send, HTTP answer) only after commit. The fanout helper takes a committed transaction's result, never a pending one |
| `user-object.ts:1975,1982,1986` `transactionSync` | Skill file writes atomic | `prisma.$transaction` |
| D1 `batch` (9 calls: `account/deletion.ts:122`, `api/bots.ts:191`, `api/groups.ts:97`, `bot-object.ts:1876`, `channels/email.ts:117`, ...) | Atomic multi-statement writes | One transaction each |

### 4.3 Alarms

One graphile job per object id, job key replaced on every change with the
earliest due time. The code that computes "earliest" today (`nextAlarm` in
`bot/scheduler.ts`, `#arm` in each object) is kept and passes its answer to
`addJob(..., { jobKey, runAt, jobKeyMode: "replace" })`. Deleting the alarm
becomes `removeJob(jobKey)`.

| Where | Today | Job | Notes |
|---|---|---|---|
| `bot-object.ts:343-344` (constructor fallback), `:434-435` (`#arm`), `:3731` (`answerApproval`), `:4037` (re-arm while deliveries pend), `:2135` (purge) | One alarm: min(harness `wake.at`, 60 s heartbeat while active, next routine deadline, 4 min coding/takeover check, earliest `routine_retries.due_at`) | `bot-alarm:<botId>` | The handler (today `alarm()` at 4023) runs under `bot:<id>`: deleted-account check and purge, `harness.resume()`, `#fireDue` (routines, retries), `#checkStuck`, `#checkCoding`, `#checkTakeover`, re-delivery of approved actions. The 60 s heartbeat stays the recovery heartbeat of rule 6 for an active bot |
| `user-object.ts:210,411` | Journal outbox retry every 30 s | (removed) | The journal row is written in the change's own transaction (5.3) |
| `user-object.ts:425,1441,1755` `#alarmAt(+10 min)` | Connector revoke retry; app-trigger sync retry | `account-alarm:<accountId>` | Same handler as `alarm()` at 415 |
| `user-object.ts:1915,1929,1945` | Push flush at `active_until` | `account-alarm:<accountId>` | |
| `user-object.ts:415-430` | Bank link renewals checked from the alarm | `account-alarm:<accountId>` | Unchanged logic |
| `computer-object.ts:386-398` (`#arm`) | min(billing block end, idle deadline, each hold's expiry); 5 min watchdog while maintenance is stored | `computer-alarm:<computerName>` | Handler from `alarm()` at 427: expire holds, idle and overtime sleep, block settle/reserve, provider keep-alive (E2B's deadline) |
| `computer-object.ts:825` (`maintain`: alarm now) and `:434` (watchdog) | A maintenance job runs from the alarm so the object stays alive; a lost instance reruns it | `computer-maintenance:<computerName>` | A graphile job with its own retry is the watchdog; the stored `saved` flag (memory `bots-maintenance-rerun-saves-unrestored`) keeps a rerun from saving twice |
| `worker.ts:636-638` `scheduled` (`17 4 * * *`) | Plugin catalog re-index | graphile crontab `plugin-index` | |
| `bot-object.ts:3730` `OUTBOUND.send` + `delivery/queue.ts:34` | Approved action delivered by the queue if the direct delivery is lost | `action-delivery:<botId>:<actionId>` | Rule 2: added in the approval's transaction with run-at = the delivery timeout plus a margin, deleted on a settled outcome. A "neither" adapter's unknown outcome is never resent (design section 24) |

### 4.4 Sockets and hibernation

| Where | Today | Replacement |
|---|---|---|
| `bot-object.ts:4042-4171` (bot socket: ticket in the first frame, subscribe with `since`, submit, stop, answer; `LiveView` from `root.watch`) | Sockets attach to the object and hibernate; the live view is built from the harness watch in the same instance | `ws` endpoint `/api/bots/<id>/socket` in `bots-api`. The lease holder runs the watch and `LiveView` (unchanged), and writes each delivery (`version`, `view` or `ops`) to `bot_frames` with a `NOTIFY bot:<id>` carrying the version. Every `bots-api` process reads new rows and sends them to its subscribed sockets; `since` catch-up reads the same table. Rows are kept for the window `LiveView` keeps today. `NOTIFY` payloads stay content-free (8 KB limit) |
| `user/hub.ts:44-247` (UI hub, tag `client`; account events; group frames) | One hub per account in the user object; upstream sockets to bots | `ws` endpoint `/api/socket` in `bots-api`, subscribed to `account:<id>` and to each subscribed bot's `bot:<id>`. `broadcast` (16 call sites in 7 files) becomes `publish("account:<id>", event)` after commit |
| `desktop/link.ts:54-171` (tag `desktop`) | The account's desktop socket on the user object | `ws` endpoint `/api/desktop/<account>/link` in `bots-api`; see section 7.3 |
| `computer-object.ts:669-773` (screen proxy to the bot's VNC, view-only filter, visibility reports, teaching recorder) | Proxied inside the computer object | The same proxy in `bots-api` with `ws` on both sides (`InputRecorder` and `ViewOnlyFilter` carry unchanged) |
| `serializeAttachment`/`deserializeAttachment`, `getTags` (31 lines) | Per-socket state survives hibernation | A plain object per connection; Node holds the socket, nothing hibernates |
| Session recheck every 30 s (`bot-object.ts:4091`, `link.ts:37`) | Revoked sessions close their sockets | Unchanged; revocation also publishes `session:<id>` so sockets close at once |
| `socket.close(4410)` on purge (`bot-object.ts:2133`, `user-object.ts:1865`) | Deletion ends live connections | `publish("account:<id>", deleted)`; each process closes its sockets with 4410 |
| `crossOrigin` and ticket auth (`worker.ts:63-79`, `auth/tickets.ts`) | Origin checks; first-frame tickets | Unchanged code in `bots-api` |

### 4.5 RPC between objects, streams and `waitUntil`

| Where | Today | Replacement |
|---|---|---|
| `bot/models.ts:14-21` `credentialModify(provider, fn)` | A function passed over RPC arrives as a stub and runs in the user object | The credential store is a `bots-core` object over Postgres in the caller's process, serialized by the credential lease (4.1) |
| `bot/local-models.ts:18-28`, `user-object.ts:935-999` `localModelFetch` (a streamed model answer through the desktop tunnel) | An RPC call returns a `ReadableStream` | Section 7.3 |
| `computer-object.ts:317,352`, `user-object.ts:2241-2280` `saveWorkspace`/`openWorkspace` | Streams between the computer and user objects (R2 segments) | One process streams the provider's export straight to S3 (and back); no object hop |
| `worker.ts:225` `fileForDownload` | A file body streamed from the user object | Streamed from S3 by `bots-api` after the session check |
| `ctx.waitUntil` (`bot-object.ts:360-369,1233`; `user-object.ts:497,1300,1345,1347,1664,1710`) | Keep the object alive for work after the answer | A detached promise in the process; work that must survive a crash also gets a backup job (rule 2): `#afterRun` memory extraction and `#deliverReplies` get `bot-after-run:<botId>:<runId>` |
| `ctx.abort` (`bot-object.ts:357`, purge at `2140`, `computer-object.ts:419`, `user-object.ts:1872`) | Reset the object | Purge deletes the rows and drops the process's cached state for that id; an alarm write failure is a thrown error that the job retries |
| `ctx.storage.deleteAll` on purge | Drop all object storage | `DELETE` by `account_id` (and `bot_id`) in one transaction, plus the durable storage rows for each bot |

### 4.6 Other Cloudflare-only edges

| Where | Replacement |
|---|---|
| `env.ts:162-166` `getKek` (Secrets Store, `TEST_KEK`) | `ENCRYPTION_KEY` (base64, 32 bytes) read in `composition.ts` |
| `worker.ts:632-635` `email` handler | `POST /hooks/email` from the forwarding Worker (`infra/bots/email-ingress`), signed with `INBOUND_MAIL_SECRET`, for the domain in `MAIL_DOMAIN` (section 7.1) |
| `env.EMAIL.send` (`channels/email.ts`, `auth/email-code.ts`) | The mail port; Cloudflare Email Service REST by default |
| `env.ASSETS.fetch` (`worker.ts:607`) | `bots-api` serves `apps/bots/web/dist` with the SPA fallback |
| `env.FILES` (R2, 9 calls in 3 files) | The object-storage port (`providers/object-storage/s3`) |
| `computer/cloudflare.ts`, `computer-object.ts:85,104-106` | Deleted in phase 4; replaced by `providers/computer/docker` |
| `registerBunOAuthFlows()` (`worker.ts:56`) | Called once in `bots-api` and `bots-worker` composition |
| `fakeComputers` module map (`computer-object.ts:52`), test clocks (`setComputerClock`, `setStuckLimits`, routine `clock`) | Kept for tests; injected through composition instead of module state where a test needs two processes |

## 5. Tables

Every table of the three objects and of D1, with its Postgres table, the
columns that scope it, and its owning topic. Rules for all of them:

- Every table gets `account_id`; per-bot tables also `bot_id`, the computer's
  tables `computer` (its name). Row-level security compares `account_id` with
  `current_setting('app.account_id')` (rule 8).
- `INTEGER` millisecond times become `bigint`; JSON text becomes `jsonb`, read
  with `readJsonColumn`; `BLOB` becomes `bytea`; `INSERT OR REPLACE` and
  `OR IGNORE` become `ON CONFLICT`.
- Singletons (`CHECK (id = 1)`) become one row per owner key.
- Tables read before an account is known (marked "system role") are read by
  the audited system scope, never by the app role without a setting.
- Sealed columns (`sealed`, `wrapped`) are listed for the secret-holder check.

### 5.1 Object and D1 tables

| Today (where) | Kind | New Postgres table | Scope columns | Topic | Note |
|---|---|---|---|---|---|
| `usage` (`billing/usage.ts:15`) | UserObject | `usage` | account_id | billing |  |
| `actions` (`bot/actions.ts:48`) | BotObject | `actions` | account_id, bot_id | actions | `attempts` stays: it is the record's delivery count shown to the bot, the queue's retries are graphile's |
| `approvals` (`bot/approvals.ts:32`) | BotObject | `approvals` | account_id, bot_id | approvals |  |
| `bot_meta` (`bot/bot-object.ts:287`) | BotObject | `bot_meta` | account_id, bot_id | bots | key/value per bot (owner, model, chain_hop, takeover_hold, policy_version, address) |
| `run_inputs` (`bot/bot-object.ts:290`) | BotObject | `run_inputs` | account_id, bot_id | runs |  |
| `bot_messages_seen` (`bot/bot-object.ts:293`) | BotObject | `bot_messages_seen` | account_id, bot_id | groups | dedupe of bot-to-bot deliveries |
| `bot_requests` (`bot/bot-object.ts:295`) | BotObject | `bot_requests` | account_id, bot_id | groups |  |
| `channel_replies` (`bot/bot-object.ts:298`) | BotObject | `channel_replies` | account_id, bot_id | channels |  |
| `routine_retries` (`bot/bot-object.ts:306`) | BotObject | `routine_retries` | account_id, bot_id | routines | due_at feeds the `bot-alarm` run-at, as it feeds the alarm today; failures stay a column (product state, not a queue attempt) |
| `host_entries` (`bot/host-entries.ts:9`) | BotObject | `host_entries` | account_id, bot_id | threads | chat rows the host adds beside the harness entries |
| `provenance` (`bot/provenance.ts:8`) | BotObject | `provenance` | account_id, bot_id | runs |  |
| `coding_runs` (`coding/runs.ts:27`) | BotObject | `coding_runs` | account_id, bot_id | runs |  |
| `computer_meta` (`computer/computer-object.ts:74`) | ComputerObject | `computer_meta` | account_id, computer | computers | keyed by computer name (account or account+bot) |
| `leases` (`computer/computer-object.ts:76`) | ComputerObject | `computer_holds` | account_id, computer | computers | renamed: `leases` is the name of the bots-db lease primitive |
| `screens` (`computer/computer-object.ts:78`) | ComputerObject | `computer_screens` | account_id, computer | computers |  |
| `saves` (`computer/save-coordinator.ts:47`) | ComputerObject | `computer_saves` | account_id, computer | computers | the save coordinator's fencing generation stays |
| `snapshots` (`computer/save-coordinator.ts:50`) | ComputerObject | `computer_snapshots` | account_id, computer | computers |  |
| `inbox` (`inbox/inbox.ts:43`) | UserObject | `inbox_items` | account_id | inbox | `inbox` is also a topic name; the table says what it holds |
| `tasks` (`inbox/inbox.ts:57`) | UserObject | `inbox_tasks` | account_id | inbox | `tasks` would collide with the harness's `durable_tasks` naming in reviews |
| `suggestions_made` (`inbox/suggestions.ts:10`) | BotObject | `suggestions_made` | account_id, bot_id | inbox |  |
| `suggestions_dismissed` (`inbox/suggestions.ts:11`) | BotObject | `suggestions_dismissed` | account_id, bot_id | inbox |  |
| `dream_state` (`memory/dream.ts:10`) | BotObject | `memory_dream_state` | account_id, bot_id | memory | one row per bot instead of `CHECK (id = 1)` |
| `history_fts` (`memory/history-tools.ts:72`) | BotObject FTS5 | `history_search` | account_id, bot_id | memory | FTS5 -> `tsvector` column + GIN index |
| `history_meta` (`memory/history-tools.ts:73`) | BotObject | `history_search_state` | account_id, bot_id | memory | one row per bot |
| `notes` (`memory/notes.ts:66`) | BotObject | `notes` | account_id, bot_id | memory |  |
| `notes_fts` (`memory/notes.ts:77`) | BotObject FTS5 | (column on notes) | account_id, bot_id | memory | FTS5 -> generated `tsvector` on notes + GIN index |
| `notes_meta` (`memory/notes.ts:78`) | BotObject | `notes_state` | account_id, bot_id | memory | one row per bot |
| `note_vectors` (`memory/notes.ts:80`) | BotObject | `note_vectors` | account_id, bot_id | memory | vector stays JSON text (no pgvector in this work) |
| `open_work` (`memory/open-work.ts:14`) | BotObject | `open_work` | account_id, bot_id | memory |  |
| `pages` (`pages/pages.ts:94`) | UserObject | `pages` | account_id | pages |  |
| `page_versions` (`pages/pages.ts:97`) | UserObject | `page_versions` | account_id | pages |  |
| `spend_limits` (`payments/spend-approvals.ts:11`) | UserObject | `spend_limits` | account_id | payments |  |
| `purchases` (`payments/spend-approvals.ts:13`) | UserObject | `purchases` | account_id | payments |  |
| `push_subscriptions` (`push/presence.ts:22`) | UserObject | `push_subscriptions` | account_id | inbox | Web Push |
| `held_pushes` (`push/presence.ts:23`) | UserObject | `held_pushes` | account_id | inbox | flushed from `account-alarm` at active_until, as today |
| `routines` (`routines/routines.ts:105`) | BotObject | `routines` | account_id, bot_id | routines | next_at drives the bot-alarm job's run-at |
| `routine_runs` (`routines/routines.ts:117`) | BotObject | `routine_runs` | account_id, bot_id | routines |  |
| `skill_files` (`skills/files.ts:14`) | UserObject | `skill_files` | account_id | skills | BLOB -> bytea |
| `skills` (`skills/library.ts:41`) | UserObject | `skills` | account_id | skills |  |
| `teach_sessions` (`skills/teach.ts:32`) | BotObject | `teach_sessions` | account_id, bot_id | skills |  |
| `teach_steps` (`skills/teach.ts:34`) | BotObject | `teach_steps` | account_id, bot_id | skills | screenshots move to object storage if rows exceed ~1 MB; decided in 3b |
| `bot_settings` (`tools/settings-tool.ts:55`) | BotObject | `bot_settings` | account_id, bot_id | bots | one row per bot instead of `CHECK (id = 1)` |
| `bot_settings_history` (`tools/settings-tool.ts:56`) | BotObject | `bot_settings_history` | account_id, bot_id | bots | version becomes per-bot (bot_id, version) |
| `security_events` (`user/audit.ts:9`) | UserObject | `security_events` | account_id | account |  |
| `balance` (`user/balance.ts:39`) | UserObject | `balances` | account_id | billing | one row per account; reserve/settle take `SELECT ... FOR UPDATE` |
| `reservations` (`user/balance.ts:47`) | UserObject | `reservations` | account_id | billing |  |
| `grants` (`user/balance.ts:56`) | UserObject | `credit_grants` | account_id | billing | idempotency of grants by key |
| `credentials` (`user/credentials.ts:12`) | UserObject | `provider_credentials` | account_id | account | sealed; listed in the sealed-columns list; refresh under a per-credential lease |
| `docs` (`user/docs.ts:6`) | UserObject | `account_docs` | account_id | account | key/value JSON documents (onboarding, sidebar, connections, revoke-pending...) |
| `enrollments` (`user/enrollment.ts:8`) | UserObject | `enrollments` | account_id | account |  |
| `files` (`user/files.ts:31`) | UserObject | `files` | account_id | files | bodies in object storage, as today |
| `journal_outbox` (`user/journal.ts:14`) | UserObject | (removed) | account_id | billing | the outbox only existed to copy into D1; the journal row is written in the same transaction |
| `data_key` (`user/user-object.ts:193`) | UserObject | `account_keys` | account_id | vault | wrapped by ENCRYPTION_KEY instead of Secrets Store |
| `bank_links` (`user/user-object.ts:206`) | UserObject | `bank_links` | account_id | payments | renewed from `account-alarm`, as today |
| `user_meta` (`user/user-object.ts:207`) | UserObject | `account_meta` | account_id | account | key/value (last_activity, active_until, country) |
| `vault` (`user/vault.ts:53`) | UserObject | `vault_items` | account_id | vault | sealed |
| `vault_reveals` (`user/vault.ts:65`) | UserObject | `vault_reveals` | account_id | vault |  |
| `accounts` (`migrations/0001_init.sql`) | D1 | `accounts` | account_id | account | RLS: `id = current_setting('app.account_id')` |
| `identities` (`migrations/0002_accounts.sql`) | D1 | `identities` | account_id | auth | read before an account is known: system role |
| `handles` (`migrations/0002_accounts.sql`) | D1 | `handles` | account_id | account | global uniqueness |
| `sessions` (`migrations/0002_accounts.sql`) | D1 | `sessions` | account_id | auth | read before an account is known: system role |
| `oauth_states` (`migrations/0002_accounts.sql`) | D1 | `oauth_states` | (none) | auth | no account: system role |
| `email_codes` (`migrations/0002_accounts.sql`) | D1 | `email_codes` | (none) | auth | no account: system role |
| `passkeys` (`migrations/0002_accounts.sql`) | D1 | `passkeys` | account_id | auth |  |
| `passkey_challenges` (`migrations/0002_accounts.sql`) | D1 | `passkey_challenges` | account_id (nullable) | auth | no account: system role |
| `billing_journal` (`migrations/0003_journal.sql`) | D1 | `billing_journal` | account_id | billing |  |
| `plugin_catalog` (`migrations/0004_plugins.sql`) | D1 | `plugin_catalog` | (global) | connectors | global catalog: no account_id, read-only to the app role |
| `routine_triggers` (`migrations/0006_routines.sql`) | D1 | `routine_triggers` | account_id | routines | routed by (kind, route_key) before an account is known: system role |
| `bot_addresses` (`migrations/0006_routines.sql`) | D1 | `bot_addresses` | account_id | mail | routed by address before an account is known: system role |
| `slack_teams` (`migrations/0006_routines.sql`) | D1 | `slack_teams` | account_id | channels |  |
| `composio_accounts` (`migrations/0006_routines.sql`) | D1 | `integration_accounts` | account_id | connectors | vendor name out of the column and table names (layout rule) |
| `channel_links` (`migrations/0007_channels.sql`) | D1 | `channel_links` | account_id | channels | routed by (channel, external_chat): system role |
| `link_codes` (`migrations/0007_channels.sql`) | D1 | `link_codes` | account_id | channels |  |
| `email_correspondents` (`migrations/0007_channels.sql`) | D1 | `mail_correspondents` | account_id | mail |  |
| `email_sends` (`migrations/0007_channels.sql`) | D1 | `mail_sends` | account_id | mail |  |
| `email_health` (`migrations/0007_channels.sql`) | D1 | `mail_health` | account_id | mail |  |
| `bots` (`migrations/0008_team.sql`) | D1 | `bots` | account_id | bots |  |
| `groups` (`migrations/0008_team.sql`) | D1 | `bot_groups` | account_id | groups |  |
| `group_messages` (`migrations/0008_team.sql`) | D1 | `group_messages` | account_id | groups |  |
| `group_turns` (`migrations/0008_team.sql`) | D1 | `group_turns` | account_id | groups |  |
| `deleted_accounts` (`migrations/0009_tombstones.sql`) | D1 | `deleted_accounts` | account_id | account | tombstones; read by every job: system role |
| `github_installations` (`migrations/0010_github_installations.sql`) | D1 | `source_control_installations` | account_id | routines | vendor name out of the table name |
| `desktop_codes` (`migrations/0011_desktop_codes.sql`) | D1 | `desktop_codes` | account_id | auth |  |
| `shared_pages` (`migrations/0012_shared_pages.sql`) | D1 | `shared_pages` | account_id | pages | read by token before an account is known: system role |

### 5.2 New tables

| Table | Topic | Why |
|---|---|---|
| durable's tables (`durable_schema`, `durable_metadata`, `record_ids`, `conversations`, `entries`, `tasks`, `submissions`, `documents`, `document_revisions`) | runs (`packages/durable`) | `storage/postgres`, one set shared by every bot with a `storage_key` column (the bot id); IDs minted per storage key (section 9.1) |
| `leases` | `bots-db` | `withLease` |
| `bot_frames` | threads | the live view's deliveries for the fanout and `since` catch-up (4.4) |
| `sign_in_attempts` | account | a provider sign-in's state for any replica (4.1) |
| `graphile_worker.*` | `bots-db` | created by graphile's own migration in `migrate` |

### 5.3 Removed

`journal_outbox` (`user/journal.ts:14`) existed only to copy journal entries
from the user object's SQLite to D1 when D1 was unreachable; the journal entry
is now written in the same transaction as the change it records. The billing
journal's idempotency (`UNIQUE (account_id, entry_key)`) is kept.

## 6. Object methods and their new homes

Generated by a static scan of the three object files (scripts kept outside the
repository): callers are `src` files outside the object that hold a stub of it
and call a method of that name; tests are the number of test files doing the
same. "Tables" follows the method's body one level into private helpers and
imported table-owning modules, so it is approximate: it is the starting list
for each topic's commit series, which reads the code itself. Sync members are
listed because some are called over RPC (an RPC call to a sync method is
async to the caller).

#### BotObject (88 methods, 62 async)

| Method | Line | Callers in src (outside the object) | Tests | Tables it touches | New home |
|---|---|---|---|---|---|
| `instanceId` (sync) | 280 | `worker.ts` | 0 | - | (dev only: replaced by the test reset helper) |
| `claim` | 452 | - | 42 | D1, bot_meta, bot_settings, bot_settings_history, bots, host_entries | bots |
| `claimManaged` | 483 | - | 0 | D1, bot_meta, bot_settings, bot_settings_history, bots, host_entries | bots |
| `managerUpdate` | 499 | - | 0 | D1, bot_meta, bot_settings, bot_settings_history, bots | bots |
| `managerFlag` (sync) | 529 | - | 1 | bot_settings, bot_settings_history | bots |
| `updateSettings` | 533 | `api/bots.ts`, `dev/seed.ts` | 16 | D1, bot_meta, bot_settings, bot_settings_history, bots, coding_runs | bots |
| `undoSettings` | 582 | - | 0 | D1, bot_meta, bot_settings, bot_settings_history, bots | bots |
| `offeredToolNames` | 712 | - | 1 | - | bots |
| `setLocalModels` | 730 | `api/settings.ts` | 0 | bot_meta | bots |
| `computerObjectName` (sync) | 735 | `api/workspace.ts` | 1 | bot_settings, bot_settings_history | computers |
| `computerBudgetChanged` | 744 | `api/settings.ts` | 1 | bot_settings, bot_settings_history | computers |
| `startTeaching` | 868 | - | 1 | teach_sessions, teach_steps | skills (teaching) |
| `recordStepFromComputer` (sync) | 877 | `computer/computer-object.ts` | 0 | teach_sessions, teach_steps | computers |
| `recordTeachStep` (sync) | 883 | - | 1 | teach_sessions, teach_steps | skills (teaching) |
| `stopTeaching` | 889 | - | 1 | host_entries, teach_sessions, teach_steps | skills (teaching) |
| `saveTeachingDraft` | 901 | - | 1 | teach_sessions, teach_steps | skills (teaching) |
| `discardTeaching` | 909 | - | 0 | teach_sessions, teach_steps | skills (teaching) |
| `toolChoices` | 923 | `api/bots.ts` | 0 | D1, bot_meta, bot_settings, bot_settings_history, host_entries | bots |
| `tools` (sync) | 932 | - | 17 | - | bots |
| `submit` | 1105 | - | 21 | bot_meta, bot_settings, bot_settings_history, coding_runs, host_entries, note_vectors, notes, notes_fts, notes_meta, provenance, routine_retries, routine_runs, routines, run_inputs, skill_files | threads / runs |
| `stop` | 1203 | `computer/computer-object.ts` | 1 | bot_meta, coding_runs, routine_retries, routine_runs, routines | threads / runs |
| `setAddress` | 1213 | - | 4 | D1, bot_meta, routine_runs, routines | bots |
| `createRoutine` | 1240 | `api/bots.ts` | 8 | D1, bot_meta, coding_runs, routine_retries, routine_runs, routines | routines |
| `updateRoutine` | 1248 | - | 1 | D1, bot_meta, coding_runs, routine_retries, routine_runs, routines | routines |
| `deleteRoutine` | 1256 | `api/work.ts` | 1 | D1, bot_meta, coding_runs, routine_retries, routine_runs, routine_triggers, routines | routines |
| `listRoutines` (sync) | 1263 | - | 3 | routine_runs, routines | routines |
| `routineRuns` (sync) | 1268 | - | 5 | routine_runs, routines | routines |
| `routineFire` | 1274 | - | 2 | approvals, bot_meta, provenance, routine_runs, routines | routines |
| `routineEvent` | 1284 | `routines/triggers.ts` | 0 | approvals, bot_meta, provenance, routine_runs, routines | routines |
| `channelMessage` | 1385 | `worker.ts` | 1 | bot_meta, channel_replies, coding_runs, provenance, routine_retries, routine_runs, routines, run_inputs | channels |
| `receiveBotMessage` | 1721 | - | 3 | D1, bot_messages_seen, bot_meta, bot_requests, bot_settings, bot_settings_history, bots, coding_runs, host_entries, provenance, routine_retries, routine_runs, routines, run_inputs | groups |
| `exportData` | 2070 | `account/export.ts`, `api/bots.ts` | 1 | bot_settings, bot_settings_history, note_vectors, notes, notes_fts, notes_meta, routine_runs, routines | bots |
| `purge` | 2116 | `account/deletion.ts`, `computer/computer-object.ts` | 1 | bot_settings, bot_settings_history | bots |
| `walletCustomer` (sync) | 2147 | `account/deletion.ts` | 0 | bot_meta | payments |
| `entity` (sync) | 2156 | `api/bots.ts`, `api/settings.ts` | 1 | bot_meta, bot_settings, bot_settings_history | bots |
| `create` | 2188 | `api/bots.ts` | 2 | D1, bot_meta, bot_settings, bot_settings_history, bots | bots |
| `updateFromClient` | 2196 | `api/bots.ts` | 0 | D1, bot_settings, bot_settings_history, bots | bots |
| `instructionVersions` (sync) | 2224 | `api/bots.ts` | 1 | bot_settings, bot_settings_history | bots |
| `history` | 2249 | `api/threads.ts` | 27 | - | threads / runs |
| `react` | 2259 | `api/threads.ts` | 0 | bot_meta | threads / runs |
| `clearConversation` | 2277 | `api/bots.ts` | 1 | D1, approvals, bot_meta, bot_settings, bot_settings_history, bots, host_entries | threads / runs |
| `exchange` (sync) | 2321 | `api/threads.ts` | 1 | host_entries | threads / runs |
| `panelUrl` | 2337 | `api/threads.ts` | 1 | host_entries | connectors (MCP Apps) |
| `appAction` | 2349 | `api/threads.ts` | 1 | actions, approvals, bot_meta, bot_settings, bot_settings_history, host_entries | connectors (MCP Apps) |
| `answerCard` | 2366 | `api/threads.ts` | 2 | bot_meta, coding_runs, host_entries, routine_retries, routine_runs, routines | threads / runs |
| `answerSuggestion` | 2410 | `api/threads.ts` | 1 | host_entries, suggestions_dismissed, suggestions_made | threads / runs |
| `saveSkillDraft` | 2429 | `api/threads.ts` | 0 | host_entries | skills |
| `clientApprovals` (sync) | 2438 | `api/threads.ts` | 0 | approvals | approvals / actions |
| `answerClientApproval` | 2452 | `api/threads.ts` | 0 | approvals | approvals / actions |
| `notes` (sync) | 2466 | `api/threads.ts` | 1 | note_vectors, notes, notes_fts, notes_meta | memory |
| `deleteNote` | 2485 | `api/threads.ts` | 1 | note_vectors, notes, notes_fts, notes_meta | memory |
| `approveNote` | 2490 | `api/threads.ts` | 1 | note_vectors, notes, notes_fts, notes_meta | memory |
| `takeNotesToShare` | 2495 | `api/threads.ts` | 0 | note_vectors, notes, notes_fts, notes_meta | memory |
| `openWork` (sync) | 2503 | `api/threads.ts` | 0 | note_vectors, notes, notes_fts, notes_meta | memory |
| `openWorkAdd` | 2507 | `api/threads.ts` | 0 | note_vectors, notes, notes_fts, notes_meta | memory |
| `openWorkUpdate` | 2511 | `api/threads.ts` | 0 | note_vectors, notes, notes_fts, notes_meta, open_work | memory |
| `openWorkDelete` | 2517 | `api/threads.ts` | 0 | note_vectors, notes, notes_fts, notes_meta | memory |
| `startTeachingFromClient` (sync) | 2522 | `api/workspace.ts` | 0 | - | skills (teaching) |
| `stopTeachingFromClient` (sync) | 2525 | `api/workspace.ts` | 0 | - | skills (teaching) |
| `discardTeachingFromClient` | 2529 | `api/workspace.ts` | 0 | - | skills (teaching) |
| `hasRoutine` (sync) | 2535 | `api/work.ts` | 0 | routine_runs, routines | bots |
| `clientRoutines` (sync) | 2539 | `api/work.ts` | 0 | - | routines |
| `createClientRoutine` (sync) | 2542 | `api/work.ts` | 1 | - | routines |
| `updateClientRoutine` | 2546 | `api/work.ts` | 2 | D1, bot_meta, coding_runs, routine_retries, routine_runs, routines | routines |
| `testRoutine` | 2559 | `api/work.ts` | 2 | approvals, bot_meta, provenance, routine_runs, routines | routines |
| `mintWebhook` | 2566 | `api/work.ts` | 1 | D1, routine_runs, routines | routines |
| `clientRuns` (sync) | 2613 | `api/work.ts` | 3 | coding_runs, host_entries, routine_runs, routines | threads / runs |
| `stopClientRun` | 2620 | `api/work.ts` | 0 | coding_runs, host_entries, routine_runs, routines | threads / runs |
| `pressButton` | 2634 | `api/work.ts` | 1 | actions, approvals, bot_meta, bot_settings, bot_settings_history | pages |
| `searchThread` | 2645 | `api/account.ts` | 0 | bot_settings, bot_settings_history | threads / runs |
| `importRecipeParts` | 2656 | `api/settings.ts` | 1 | bot_settings, bot_settings_history, host_entries, note_vectors, notes, notes_fts, notes_meta | bots |
| `importSeed` | 2696 | `dev/seed.ts` | 0 | actions, approvals, bot_meta, bot_settings, bot_settings_history, host_entries, note_vectors, notes, notes_fts, notes_meta | bots |
| `groupTurn` | 2755 | `user/hub.ts` | 0 | bot_meta, bot_settings, bot_settings_history | groups |
| `codingRunLive` (sync) | 2916 | `coding/routes.ts` | 0 | coding_runs | coding (runs topic) |
| `codingStatus` | 2923 | `coding/routes.ts` | 0 | bot_settings, bot_settings_history, coding_runs, host_entries | coding (runs topic) |
| `stopCodingRun` | 2960 | `api/bots.ts` | 0 | coding_runs | coding (runs topic) |
| `codingPullRequestClosed` | 2992 | `routines/github-app.ts` | 0 | coding_runs, host_entries | coding (runs topic) |
| `setWallet` | 3048 | - | 1 | bot_meta | payments |
| `answerOwnerCard` | 3297 | - | 3 | bot_meta, coding_runs, host_entries, routine_retries, routine_runs, routines | threads / runs |
| `currentSettings` (sync) | 3536 | - | 1 | bot_settings, bot_settings_history | bots |
| `createManagedRoutine` | 3541 | - | 0 | D1, bot_meta, bots, coding_runs, routine_retries, routine_runs, routines | routines |
| `pendingApprovals` (sync) | 3626 | - | 6 | approvals | approvals / actions |
| `answerApproval` | 3705 | - | 9 | actions, approvals | approvals / actions |
| `deliverAction` (sync) | 3738 | `delivery/queue.ts` | 2 | D1, actions, bot_meta, bot_settings, bot_settings_history, github_installations, host_entries, provenance | approvals / actions |
| `alarm` | 4023 | - | 2 | D1, actions, bot_meta, bot_settings, bot_settings_history, coding_runs, host_entries, routine_retries, routine_runs, routines | runs (bot-alarm job) |
| `fetch` | 4042 | `user/hub.ts`, `worker.ts` | 16 | - | threads (bot socket in bots-api, NOTIFY fanout) |
| `webSocketMessage` | 4050 | - | 0 | - | threads (bot socket in bots-api, NOTIFY fanout) |
| `webSocketClose` (sync) | 4126 | - | 1 | - | threads (bot socket in bots-api, NOTIFY fanout) |

#### UserObject (179 methods, 74 async)

| Method | Line | Callers in src (outside the object) | Tests | Tables it touches | New home |
|---|---|---|---|---|---|
| `instanceId` (sync) | 182 | `worker.ts` | 0 | - | (dev only) |
| `fetch` | 217 | `bot/bot-object.ts`, `worker.ts` | 16 | - | account (UI hub socket + fanout) |
| `webSocketMessage` | 221 | - | 0 | - | account (UI hub socket + fanout) |
| `webSocketClose` (sync) | 225 | - | 0 | - | account (UI hub socket + fanout) |
| `broadcast` (sync) | 236 | `api/bots.ts`, `api/groups.ts`, `api/work.ts`, `api/workspace.ts`, `bot/bot-object.ts`, `computer/computer-object.ts` | 0 | - | account (UI hub socket + fanout) |
| `desktopOnline` (sync) | 239 | - | 2 | - | computers (desktop link) |
| `desktopExec` (sync) | 243 | `bot/bot-object.ts` | 0 | - | computers (desktop link) |
| `recordSecurityEvent` (sync) | 272 | `auth/oauth.ts`, `worker.ts` | 0 | security_events | account (audit) |
| `securityEvents` (sync) | 275 | `api/settings.ts` | 1 | security_events | account (audit) |
| `vaultPut` | 289 | `bot/bot-object.ts`, `worker.ts` | 4 | data_key, security_events, vault, vault_reveals | vault |
| `vaultList` (sync) | 295 | `bot/bot-object.ts`, `computer/computer-object.ts`, `worker.ts` | 2 | vault, vault_reveals | vault |
| `vaultDelete` (sync) | 299 | `bot/bot-object.ts`, `worker.ts` | 1 | security_events, vault, vault_reveals | vault |
| `vaultReveal` | 306 | `bot/bot-object.ts`, `computer/computer-object.ts` | 1 | data_key, security_events, vault, vault_reveals | vault |
| `vaultEnvironment` | 317 | `bot/bot-object.ts` | 1 | data_key, vault, vault_reveals | vault |
| `credentials` (sync) | 327 | - | 4 | credentials, data_key | account (providers and models) |
| `credentialRead` (sync) | 333 | `bot/models.ts`, `channels/slack.ts` | 0 | - | account (providers and models) |
| `credentialList` (sync) | 336 | `bot/models.ts` | 1 | - | account (providers and models) |
| `credentialModify` (sync) | 339 | `bot/models.ts`, `channels/slack-install.ts` | 0 | - | account (providers and models) |
| `credentialDelete` | 346 | `api/account.ts`, `bot/models.ts` | 1 | security_events | account (providers and models) |
| `resolveAuth` | 353 | - | 2 | - | account (providers and models) |
| `beginEnrollment` | 358 | `api/account.ts` | 2 | enrollments | account (providers and models) |
| `completeEnrollment` | 363 | - | 2 | enrollments | account (providers and models) |
| `reserve` | 372 | `computer/computer-object.ts` | 2 | D1, balance, grants, journal_outbox, reservations | billing |
| `settle` | 380 | `computer/computer-object.ts` | 1 | D1, balance, grants, journal_outbox, reservations | billing |
| `balance` (sync) | 385 | - | 5 | balance, grants, reservations | billing |
| `grantCredits` | 390 | - | 9 | D1, balance, grants, journal_outbox, reservations | billing |
| `setSpendingLimit` | 395 | - | 2 | D1, balance, grants, journal_outbox, reservations | billing |
| `alarm` | 415 | - | 3 | D1, composio_accounts, docs, journal_outbox | account (account-alarm job) |
| `account` | 433 | `api/account.ts`, `api/bots.ts`, `bot/bot-object.ts`, `computer/computer-object.ts` | 0 | D1, accounts, handles | account |
| `updateAccount` | 454 | `api/account.ts` | 1 | - | account |
| `sidebar` (sync) | 470 | `api/bots.ts`, `api/groups.ts` | 2 | inbox, tasks | bots (sidebar state) |
| `setBotFlags` (sync) | 482 | `api/bots.ts`, `bot/bot-object.ts` | 0 | - | bots (sidebar state) |
| `setGroupFlags` (sync) | 485 | `api/groups.ts` | 0 | - | bots (sidebar state) |
| `setSections` (sync) | 488 | `api/bots.ts` | 0 | - | bots (sidebar state) |
| `reactions` (sync) | 491 | `api/groups.ts` | 0 | - | bots (sidebar state) |
| `react` (sync) | 494 | `api/groups.ts`, `api/threads.ts` | 0 | - | bots (sidebar state) |
| `sharedMemory` (sync) | 500 | `api/threads.ts`, `bot/bot-object.ts` | 0 | - | memory (shared) |
| `addSharedNotes` (sync) | 503 | `api/threads.ts`, `bot/bot-object.ts` | 1 | - | memory (shared) |
| `onboarding` (sync) | 508 | `api/account.ts` | 0 | docs | account |
| `markOnboarding` (sync) | 512 | `api/bots.ts`, `worker.ts` | 0 | docs | account |
| `catchUpNow` | 519 | `api/account.ts` | 0 | inbox, tasks, user_meta | inbox |
| `searchAccount` (sync) | 536 | `api/account.ts` | 0 | page_versions, pages | account |
| `providers` | 545 | `api/account.ts` | 0 | - | account (providers and models) |
| `beginSignIn` (sync) | 563 | `api/account.ts` | 1 | security_events | account (providers and models) |
| `readSignIn` (sync) | 572 | `api/account.ts` | 0 | - | account (providers and models) |
| `answerSignIn` (sync) | 575 | `api/account.ts` | 0 | - | account (providers and models) |
| `cancelSignIn` (sync) | 578 | `api/account.ts` | 0 | - | account (providers and models) |
| `connectApiKey` | 581 | `api/account.ts` | 1 | security_events | account (providers and models) |
| `completeEnrollmentFor` | 592 | `api/account.ts` | 0 | enrollments, security_events | account (providers and models) |
| `fillDefaultModel` | 605 | `api/bots.ts` | 0 | - | account (providers and models) |
| `models` | 622 | `api/account.ts` | 1 | - | account (providers and models) |
| `codingSignIn` | 641 | `bot/bot-object.ts` | 0 | - | coding (runs topic) |
| `codingCredential` | 652 | `coding/routes.ts` | 0 | security_events | coding (runs topic) |
| `codingModel` (sync) | 667 | `bot/bot-object.ts` | 0 | docs | coding (runs topic) |
| `codingSettings` | 672 | `api/settings.ts` | 0 | D1, github_installations, identities | coding (runs topic) |
| `setCodingModel` | 693 | `api/settings.ts` | 0 | docs | coding (runs topic) |
| `backupModels` (sync) | 704 | `api/settings.ts`, `bot/bot-object.ts` | 1 | docs | account (providers and models) |
| `setBackupModels` | 708 | `api/settings.ts` | 1 | docs | account (providers and models) |
| `fileRef` (sync) | 729 | `api/threads.ts` | 0 | files | files |
| `fileUrl` (sync) | 733 | `api/threads.ts` | 0 | - | files |
| `pinFile` (sync) | 736 | `api/threads.ts` | 1 | files | files |
| `pageDelete` | 740 | `api/work.ts` | 0 | D1, page_versions, pages, shared_pages | pages |
| `pagePin` (sync) | 748 | `api/work.ts` | 0 | page_versions, pages | pages |
| `deleteFile` | 755 | `api/threads.ts` | 0 | (R2), files | files |
| `pageVersions` (sync) | 759 | `api/work.ts` | 0 | page_versions, pages | pages |
| `pageVersion` (sync) | 762 | `api/work.ts` | 0 | page_versions, pages | pages |
| `pageRestore` (sync) | 765 | `api/work.ts` | 0 | page_versions, pages | pages |
| `pageExport` | 770 | `api/work.ts` | 0 | files, page_versions, pages | pages |
| `inboxAll` (sync) | 780 | `api/work.ts` | 0 | inbox, tasks | inbox |
| `inboxMark` (sync) | 783 | `api/work.ts` | 0 | inbox, tasks | inbox |
| `taskAdd` (sync) | 789 | `api/work.ts` | 0 | inbox, tasks | inbox |
| `taskUpdate` (sync) | 792 | `api/work.ts` | 0 | inbox, tasks | inbox |
| `approvalSettings` (sync) | 803 | `api/settings.ts`, `bot/bot-object.ts` | 1 | - | approvals |
| `updateApprovalSettings` (sync) | 806 | `api/settings.ts`, `bot/bot-object.ts` | 3 | security_events | approvals |
| `homeRouting` (sync) | 826 | `api/settings.ts` | 1 | - | computers (desktop link) |
| `homeRoutingForDesktop` (sync) | 833 | `api/settings.ts` | 1 | - | computers (desktop link) |
| `localModelServers` (sync) | 842 | `bot/bot-object.ts` | 0 | - | computers (desktop link) |
| `localModels` (sync) | 845 | `api/settings.ts` | 0 | - | computers (desktop link) |
| `saveLocalServer` | 859 | `api/settings.ts` | 1 | docs, security_events | computers (desktop link) |
| `removeLocalServer` | 885 | `api/settings.ts` | 1 | docs, security_events | computers (desktop link) |
| `findLocalModels` | 903 | `api/settings.ts` | 1 | - | computers (desktop link) |
| `localModelFetch` | 935 | `bot/local-models.ts` | 0 | - | computers (desktop link) |
| `homeFetch` | 999 | `computer/computer-object.ts` | 1 | - | computers (desktop link) |
| `updateHomeRouting` (sync) | 1025 | `api/settings.ts` | 1 | - | computers (desktop link) |
| `tailscale` (sync) | 1032 | `api/settings.ts` | 0 | - | computers (tailscale) |
| `joinTailscale` | 1035 | `api/settings.ts` | 0 | - | computers (tailscale) |
| `leaveTailscale` | 1039 | `api/settings.ts` | 0 | - | computers (tailscale) |
| `payments` (sync) | 1044 | `api/settings.ts` | 0 | docs, spend_limits | payments |
| `linkWallet` | 1051 | `api/settings.ts` | 1 | docs | payments |
| `walletCustomer` (sync) | 1059 | `account/deletion.ts`, `bot/bot-object.ts` | 0 | docs | payments |
| `setSpendLimits` (sync) | 1062 | `api/settings.ts` | 0 | purchases, spend_limits | payments |
| `finance` | 1068 | `api/settings.ts` | 0 | - | payments (finance) |
| `bankLinkToken` | 1076 | `api/settings.ts` | 0 | - | payments (finance) |
| `unlinkBank` | 1081 | `api/settings.ts` | 0 | bank_links | payments (finance) |
| `channels` | 1095 | `api/settings.ts` | 1 | D1, bot_addresses, bots, channel_links, docs, slack_teams | channels |
| `telegramCode` (sync) | 1129 | `api/settings.ts` | 0 | D1 | channels |
| `slackChannelCode` (sync) | 1133 | `api/settings.ts` | 1 | D1 | channels |
| `linkSlackDms` | 1136 | `api/settings.ts` | 1 | D1, channel_links, slack_teams | channels |
| `updateChannelLink` | 1151 | `api/settings.ts` | 1 | D1, channel_links, docs | channels |
| `setChannelTitle` (sync) | 1165 | `worker.ts` | 0 | docs | channels |
| `channelRules` (sync) | 1170 | `bot/bot-object.ts` | 0 | docs | channels |
| `deleteChannelLink` | 1173 | `api/settings.ts` | 0 | D1, channel_links | channels |
| `billing` (sync) | 1180 | `api/settings.ts`, `computer/computer-object.ts` | 1 | balance, files, grants, reservations, user_meta | billing |
| `cancelAtPeriodEnd` (sync) | 1213 | `api/settings.ts` | 1 | user_meta | billing |
| `setSpendingLimitDollars` | 1217 | `api/settings.ts` | 2 | - | billing |
| `setAutoTopUp` (sync) | 1222 | `api/settings.ts` | 0 | - | billing |
| `usageRows` (sync) | 1226 | `api/work.ts` | 0 | usage | billing |
| `catalog` | 1311 | `api/workspace.ts`, `bot/bot-object.ts`, `connectors/composio-tools.ts` | 5 | D1, composio_accounts, docs, plugin_catalog | connectors |
| `appEvents` | 1396 | `api/workspace.ts` | 1 | D1, docs, plugin_catalog | connectors |
| `appEventTitle` (sync) | 1413 | `routines/composio-events.ts` | 1 | docs | connectors |
| `syncAppTriggers` (sync) | 1426 | `bot/bot-object.ts` | 1 | D1, composio_accounts, docs, routine_triggers | connectors |
| `appTriggerNotice` | 1491 | `routines/composio-events.ts` | 0 | D1, composio_accounts, docs | connectors |
| `connectApp` | 1510 | `api/workspace.ts` | 6 | D1, composio_accounts, docs, plugin_catalog | connectors |
| `helperPresets` (sync) | 1588 | `api/workspace.ts`, `bot/bot-object.ts` | 1 | docs | connectors |
| `finishServerSignIn` | 1628 | `worker.ts` | 1 | docs | connectors |
| `testServer` (sync) | 1634 | `api/workspace.ts` | 1 | - | connectors |
| `checkConnection` | 1637 | `api/workspace.ts` | 0 | - | connectors |
| `removeCustomServer` | 1642 | `api/workspace.ts` | 2 | docs, security_events | connectors |
| `mcpTools` | 1652 | `bot/bot-object.ts` | 0 | docs | connectors |
| `mcpPermission` (sync) | 1672 | `bot/bot-object.ts` | 1 | docs | connectors |
| `mcpPanelMayCall` (sync) | 1681 | `bot/bot-object.ts` | 1 | - | connectors |
| `mcpCall` | 1689 | `bot/bot-object.ts` | 1 | (R2) | connectors |
| `connectionsDoc` (sync) | 1714 | `bot/bot-object.ts` | 1 | docs | connectors |
| `disconnectApp` | 1744 | `api/workspace.ts` | 4 | D1, composio_accounts, docs, security_events | connectors |
| `updateConnection` | 1765 | `api/workspace.ts` | 2 | docs | connectors |
| `addCustomServer` | 1774 | `api/workspace.ts` | 3 | docs, security_events | connectors |
| `importSeed` | 1811 | `dev/seed.ts` | 0 | docs, inbox, page_versions, pages, purchases, spend_limits, tasks, user_meta, vault, vault_reveals | account |
| `exportData` | 1839 | `account/export.ts`, `api/bots.ts` | 1 | files, page_versions, pages, security_events, skill_files | account |
| `purge` | 1864 | `account/deletion.ts`, `bot/bot-object.ts`, `computer/computer-object.ts` | 1 | - | account |
| `revokeBanks` | 1883 | `account/deletion.ts` | 0 | bank_links | payments (finance) |
| `stripeCustomer` (sync) | 1895 | `account/deletion.ts`, `api/settings.ts` | 0 | user_meta | billing |
| `subscribePush` (sync) | 1901 | `worker.ts` | 1 | held_pushes, push_subscriptions | inbox (push) |
| `unsubscribePush` (sync) | 1904 | `worker.ts` | 0 | held_pushes, push_subscriptions | inbox (push) |
| `setPushPreviews` (sync) | 1907 | - | 1 | held_pushes, push_subscriptions | inbox (push) |
| `presence` | 1912 | `bot/bot-object.ts` | 4 | held_pushes, push_subscriptions | inbox (push) |
| `notify` | 1920 | `bot/bot-object.ts` | 2 | held_pushes, push_subscriptions | inbox (push) |
| `flushPushes` | 1928 | - | 1 | held_pushes, push_subscriptions, user_meta | inbox (push) |
| `badgeCount` (sync) | 1940 | - | 0 | inbox, tasks | inbox (push) |
| `putFile` | 1952 | `api/account.ts`, `api/threads.ts`, `bot/bot-object.ts` | 4 | (R2), data_key, files | files |
| `getFile` | 1957 | `bot/bot-object.ts` | 0 | (R2), data_key, files | files |
| `fileForDownload` | 1962 | `worker.ts` | 0 | files | files |
| `listFiles` (sync) | 1967 | `api/threads.ts`, `bot/bot-object.ts` | 2 | files | files |
| `skillAdd` (sync) | 1973 | `api/workspace.ts`, `bot/bot-object.ts` | 3 | skills | skills |
| `skillFile` (sync) | 1978 | `api/workspace.ts`, `bot/bot-object.ts` | 2 | skill_files | skills |
| `skillPutFiles` (sync) | 1981 | `api/workspace.ts`, `bot/bot-object.ts` | 1 | skills | skills |
| `skillReplaceFiles` (sync) | 1985 | - | 0 | skills | skills |
| `skillDeleteFile` (sync) | 1988 | `api/workspace.ts`, `bot/bot-object.ts` | 1 | skill_files, skills | skills |
| `skillList` (sync) | 1994 | `api/workspace.ts`, `bot/bot-object.ts` | 4 | skills | skills |
| `skillUpdate` (sync) | 1997 | `api/workspace.ts`, `bot/bot-object.ts` | 0 | skills | skills |
| `skillShare` (sync) | 2000 | `api/workspace.ts` | 1 | skills | skills |
| `skillDelete` (sync) | 2003 | `api/workspace.ts`, `bot/bot-object.ts` | 1 | skills | skills |
| `pageCreate` (sync) | 2020 | `bot/bot-object.ts` | 2 | page_versions, pages | pages |
| `pageUpdate` (sync) | 2023 | `api/work.ts`, `bot/bot-object.ts` | 0 | page_versions, pages | pages |
| `pageGet` (sync) | 2030 | `api/work.ts`, `bot/bot-object.ts`, `worker.ts` | 1 | page_versions, pages | pages |
| `pageMarkdown` (sync) | 2033 | `worker.ts` | 0 | page_versions, pages | pages |
| `refreshRoutineWidgets` | 2037 | `bot/bot-object.ts` | 0 | page_versions, pages | pages |
| `pageList` (sync) | 2048 | `api/work.ts`, `bot/bot-object.ts` | 0 | page_versions, pages | pages |
| `inboxAdd` (sync) | 2052 | `bot/bot-object.ts` | 1 | inbox, tasks | inbox |
| `inboxList` (sync) | 2057 | - | 7 | inbox, tasks | inbox |
| `inboxResolveApproval` (sync) | 2060 | `bot/bot-object.ts` | 0 | inbox, tasks | inbox |
| `inboxResolveEntry` (sync) | 2063 | `bot/bot-object.ts` | 0 | inbox, tasks | inbox |
| `touch` (sync) | 2068 | - | 0 | user_meta | account |
| `plan` (sync) | 2076 | - | 1 | user_meta | billing |
| `planAllows` (sync) | 2079 | `bot/bot-object.ts` | 0 | - | billing |
| `applyBilling` (sync) | 2083 | `worker.ts` | 2 | balance, grants, reservations, user_meta | billing |
| `recordUsage` (sync) | 2120 | `bot/bot-object.ts` | 1 | usage | billing |
| `usage` (sync) | 2123 | - | 1 | usage | billing |
| `country` (sync) | 2130 | `bot/bot-object.ts` | 0 | user_meta | account |
| `setCountry` (sync) | 2133 | - | 1 | user_meta | account |
| `setSpendLimit` (sync) | 2137 | - | 1 | purchases, spend_limits | payments |
| `spendCheck` (sync) | 2140 | `bot/bot-object.ts` | 0 | purchases, spend_limits | payments |
| `spendCommit` (sync) | 2144 | `bot/bot-object.ts` | 0 | purchases, spend_limits | payments |
| `purchaseCancel` (sync) | 2150 | `bot/bot-object.ts` | 0 | purchases | payments |
| `purchaseIssued` (sync) | 2153 | `bot/bot-object.ts` | 0 | inbox, tasks | payments |
| `linkBank` | 2163 | `api/settings.ts` | 4 | bank_links | payments (finance) |
| `renewBankLinks` | 2199 | - | 1 | bank_links, inbox, tasks | payments (finance) |
| `bankAccounts` | 2226 | `bot/bot-object.ts` | 1 | - | payments (finance) |
| `saveWorkspace` | 2241 | `computer/computer-object.ts` | 0 | (R2), data_key | files |
| `openWorkspace` | 2256 | `computer/computer-object.ts` | 0 | (R2), data_key | files |

#### ComputerObject (29 methods, 22 async)

| Method | Line | Callers in src (outside the object) | Tests | Tables it touches | New home |
|---|---|---|---|---|---|
| `instanceId` (sync) | 67 | `worker.ts` | 0 | - | (dev only) |
| `status` (sync) | 180 | `bot/bot-object.ts` | 2 | computer_meta, leases, saves, snapshots | computers |
| `acquire` | 196 | `bot/bot-object.ts` | 4 | computer_meta, leases | computers |
| `heartbeat` | 218 | `bot/bot-object.ts` | 1 | computer_meta, leases | computers |
| `release` | 224 | `bot/bot-object.ts` | 2 | computer_meta, leases | computers |
| `budgetChanged` | 234 | `bot/bot-object.ts`, `user/user-object.ts` | 0 | computer_meta, leases | computers |
| `everUsed` | 404 | `bot/bot-object.ts` | 0 | computer_meta | computers |
| `destroyForDeletion` | 408 | `account/deletion.ts`, `bot/bot-object.ts` | 0 | - | computers |
| `purge` | 412 | `account/deletion.ts`, `bot/bot-object.ts`, `user/user-object.ts` | 1 | - | computers |
| `alarm` | 427 | - | 0 | D1, computer_meta, leases | computers (computer-alarm job) |
| `openTransport` | 476 | - | 1 | leases | computers |
| `browser` | 510 | `bot/bot-object.ts` | 2 | leases | computers |
| `fillLogin` | 533 | `bot/bot-object.ts` | 1 | leases | computers |
| `fillCard` | 553 | `bot/bot-object.ts` | 0 | leases | computers |
| `desktop` | 562 | `bot/bot-object.ts` | 0 | computer_meta, leases | computers |
| `screenUrl` | 591 | `api/workspace.ts` | 3 | - | computers (screens, in bots-api) |
| `checkScreen` | 598 | - | 2 | screens | computers (screens, in bots-api) |
| `revokeScreens` (sync) | 607 | `bot/bot-object.ts` | 1 | screens | computers (screens, in bots-api) |
| `fetch` | 614 | `bot/bot-object.ts`, `worker.ts` | 4 | computer_meta, leases | computers (screens, in bots-api) |
| `startRecording` (sync) | 782 | `bot/bot-object.ts` | 0 | - | skills (teaching) |
| `stopRecording` | 787 | `bot/bot-object.ts` | 0 | - | skills (teaching) |
| `maintain` | 819 | - | 0 | computer_meta | computers |
| `clientState` | 898 | `api/workspace.ts` | 1 | computer_meta, leases, saves, snapshots | computers |
| `setControl` | 917 | `api/workspace.ts` | 1 | computer_meta | computers |
| `startMaintenance` | 925 | `api/workspace.ts` | 1 | - | computers |
| `setupScript` (sync) | 930 | `api/workspace.ts` | 0 | computer_meta | computers |
| `privateBot` (sync) | 935 | - | 0 | - | computers |
| `protectedInput` | 940 | `api/workspace.ts` | 0 | leases | computers |
| `setSetupScript` (sync) | 947 | `api/workspace.ts` | 0 | computer_meta | computers |

## 7. Decisions on the handoff's gaps (owner, 2026-11-20)

### 7.1 Inbound mail: the domain is configuration

Found: Cloudflare Email Routing has catch-all rules only on an apex domain; a
subdomain such as `bots.knightcode.dev` takes literal rules, at most 200 per
domain (Email Service docs, "Configure subdomains" and "Email routing rules
and addresses", 2026-10-15). Neither `bots.knightcode.dev` nor `knightcode.dev`
has an MX record today, so the Worker's catch-all plan was never exercised.

Decided:

- The code does not choose the domain. `MAIL_DOMAIN` names it everywhere
  (bot addresses, outbound `from`, the forwarding Worker's check); it
  defaults to `bots.knightcode.dev` until the owner changes it.
- Build the forwarding Worker (`infra/bots/email-ingress`) and
  `POST /hooks/email` for a catch-all on whatever `MAIL_DOMAIN` is. No
  per-address routing rules are built.
- The owner's plan: a dedicated apex domain for bot mail, picked and bought
  before phase 6, so its catch-all reaches the forwarding Worker, it is not
  capped at 200 addresses, and bot mail's sender reputation stays off
  `knightcode.dev`. The address change in design section 10 comes with it.
- Phase 6 flags this again: inbound mail on Railway staging needs that
  domain.

### 7.2 `bots-core` may import the engine libraries at runtime

Found: the files the handoff sends to `bots-core` import runtime values from
the shared libraries, which the rule allowed only as types:

| Library | Files | Runtime values (examples) |
|---|---|---|
| `@knightcode/durable` | 16 | `defineTool` in 14 tool files; `section`, `defineExtension`, `hook`, `GenerationTask`, `createToolSearchExtension`, `createBashTool` (`tools/catalog.ts:9-12`); `AssistantEntry`, `UserEntry`, `ConversationTranscript` (`bot/socket.ts:11-18`, `memory/history-tools.ts:6`) |
| `@knightcode/chord` | 4 (not counting `host-sql.ts`, which is deleted) | `BACKGROUND_CONTEXT` (`bot-object.ts`, `memory/memory.ts:3`, `memory/history-tools.ts:7`), `diffRevisions` (`bot/socket.ts:8`) |
| `@knightcode/ai` | 5 (not counting `worker.ts` and `dev/`) | `builtinModels` (`bot/models.ts`), `builtinProviders` (`coding/run-script.ts`), `refreshStoredOAuthCredential` and sign-in flows (`user-object.ts`), `createProvider` (`bot/local-models.ts`) |
| `@knightcode/mcp`, `@knightcode/env` | 2 + 2 | `McpClient`, `authorizeMcp` (`connectors/mcp.ts`, `mcp-servers.ts`); `RemoteExecutionEnv`, `webSocketTransport` (`bot-object.ts:63`, `computer/bridged.ts:5`) |

Decided: `bots-core` may import the portable entry points of
`@knightcode/durable`, `@knightcode/chord`, `@knightcode/ai`,
`@knightcode/mcp` and `@knightcode/env` at runtime, never an entry point
ending in `/node`, `/bun` or `/cloudflare` (or a path under one, such as
`@knightcode/durable/storage/sqlite/cloudflare`). The rest of the rule stands:
no vendor SDK, no `process.env`, no Node-only API outside `src/node/`.
`scripts/checks/bots-import-boundaries.test.mjs` enforces exactly this.

Rejected: moving the agent-runtime code to `bots-adapters` (it splits every
topic across two packages); listing the files in the allowlist (they would
never be split, which is what the allowlist is for).

### 7.3 The desktop link is relayed through Postgres

Found: the desktop app's socket is one connection to one `bots-api` process,
and two features cross it from a run that may execute anywhere: `desktopExec`
(`user-object.ts:243`) and local model servers streamed through the desktop
tunnel (`localModelFetch`, `user-object.ts:935`; `bot/local-models.ts`).

Decided:

- The process holding the desktop socket holds the lease `desktop:<account>`.
- A request (a command, or a tunnel to a local model server) is a row plus
  `NOTIFY desktop:<account>`. The holder runs it on the socket and answers
  with `NOTIFY desktop-reply:<request>` in chunks below the 8 KB payload
  limit, ending with a final chunk or an error.
- A requester whose holder's lease lapses mid-request fails that request with
  a clear error and never repeats it: a command may already have run on the
  owner's PC, and a model request may have been billed.
- No run affinity: runs execute wherever their bot's lease is.

Required tests (phase 3b, the desktop and local-models topics):

- A run in a process without the desktop socket gets a streamed local-model
  reply and a `desktopExec` result through the relay.
- The socket holder dies mid-request: the request fails cleanly, and it is not
  sent again.

### 7.4 Browser tests already failing are baseline failures

Decided: the three fake-backend failures in section 1.3 are baseline failures
of that suite: `chat.e2e.ts:4` (`composer-streaming.png`), `mobile.e2e.ts:7`
(`phone-chat.png`) and `conversation-avatars.e2e.ts:20`. The owner has the UI
updated separately. This work does not touch `apps/bots/web` or
`packages/bots-ui`.

### 7.5 Corrected counts and other notes

- A second regular flake: `local-models.test.ts:104` (section 1.1).
- D1 use is 155 `prepare` calls in 36 files (the handoff said 113); R2 is 9
  calls in 3 files (it said 10). The other counts match.
- The REST send takes `from` as `{address, name}` and `reply_to`; the Workers
  binding takes `{email, name}` and `replyTo` ("Specify recipients",
  2026-11-17), so the REST body is written new, not copied from today's
  `send_email` code.
- Durable's storage allows one owning process (README ~883); readers in other
  processes see held commits once stored (spec section 4). So `getHistory`
  and other reads in `bots-api` read durable storage directly, and the live
  view comes from the lease holder (4.4).
- New dependencies (approved 2026-11-20): `prisma`, `@prisma/client`,
  `@prisma/adapter-pg`, `pg`, `graphile-worker` and `@aws-sdk/client-s3`, at
  exact versions, in one commit of their own. Hono 4.13.13,
  `@hono/node-server` 2.1.1, `ws` 8.21.3 and esbuild 0.28.2 are already in
  `bun.lock`.

## 8. Routes and their topics

All 181 routes. Handlers move to `apps/bots-api` and call `bots-core`; the
route table, request and response shapes stay in `packages/bots-protocol`.

| Topic (`bots-core/src/<topic>`) | Routes | Today's handler file(s) |
|---|---|---|
| account (8) | `getAccount`, `updateAccount`, `claimHandle`, `exportAccount`, `deleteAccount`, `getOnboarding`, `search`, `listSecurityEvents` | `api/account.ts`, `api/settings.ts` |
| auth (5) | `listSignInMethods`, `beginPasskey`, `addPasskey`, `deletePasskey`, `issueTicket` | `api/account.ts` |
| account (providers and models) (16) | `listProviders`, `connectProvider`, `disconnectProvider`, `beginSignIn`, `readSignIn`, `answerSignIn`, `cancelSignIn`, `beginEnrollment`, `completeEnrollment`, `listModels`, `getBackupModels`, `setBackupModels`, `getLocalModels`, `findLocalModels`, `saveLocalServer`, `removeLocalServer` | `api/account.ts`, `api/settings.ts` |
| bots (19) | `listBots`, `createBot`, `getBot`, `updateBot`, `duplicateBot`, `archiveBot`, `restoreBot`, `markUnread`, `setSections`, `listInstructionVersions`, `restoreInstructions`, `setBotApps`, `claimBotAddress`, `listTemplates`, `exportBot`, `importRecipe`, `listManagedBots`, `setManagedBots`, `listBotTools` | `api/bots.ts`, `api/settings.ts` |
| threads (8) | `clearConversation`, `getHistory`, `getExchange`, `react`, `answerSuggestion`, `undoSettingsChange`, `answerSecretRequest`, `linkPreview` | `api/bots.ts`, `api/threads.ts`, `api/groups.ts` |
| runs (5) | `stopCodingRun`, `listRuns`, `stopRun`, `getCodingSettings`, `setCodingModel` | `api/bots.ts`, `api/work.ts`, `api/settings.ts` |
| groups (6) | `getGroupHistory`, `reactInGroup`, `createGroup`, `getGroup`, `updateGroup`, `deleteGroup` | `api/groups.ts` |
| files (5) | `uploadFile`, `listFiles`, `deleteFile`, `pinFile`, `getFile` | `api/threads.ts` |
| approvals (4) | `listApprovals`, `answerApproval`, `getApprovalSettings`, `updateApprovalSettings` | `api/threads.ts`, `api/settings.ts` |
| memory (10) | `listNotes`, `getNote`, `deleteNote`, `approveNote`, `shareNotes`, `getSharedMemory`, `listOpenWork`, `addOpenWork`, `updateOpenWork`, `deleteOpenWork` | `api/threads.ts` |
| computers (12) | `getComputer`, `getScreen`, `setControl`, `runMaintenance`, `getSetupScript`, `putSetupScript`, `protectedInput`, `getHomeRouting`, `updateHomeRouting`, `getTailscale`, `joinTailscale`, `leaveTailscale` | `api/workspace.ts`, `api/settings.ts` |
| skills (15) | `saveSkillDraft`, `discardSkillDraft`, `startTeaching`, `stopTeaching`, `discardTeaching`, `listSkills`, `createSkill`, `updateSkill`, `deleteSkill`, `shareSkill`, `readSkillFile`, `putSkillFile`, `deleteSkillFile`, `previewGitHubSkills`, `addGitHubSkills` | `api/threads.ts`, `api/workspace.ts` |
| connectors (13) | `getPanelUrl`, `appAction`, `listCatalog`, `getCatalogEntry`, `listAppEvents`, `connectApp`, `disconnectApp`, `updateConnection`, `addCustomServer`, `testServer`, `checkConnection`, `removeCustomServer`, `listHelperPresets` | `api/threads.ts`, `api/workspace.ts` |
| routines (8) | `listRoutines`, `getRoutine`, `createRoutine`, `updateRoutine`, `deleteRoutine`, `testRoutine`, `mintWebhook`, `estimateWatch` | `api/work.ts`, `api/bots.ts` |
| pages (12) | `listPages`, `getPage`, `updatePage`, `deletePage`, `pinPage`, `listPageVersions`, `getPageVersion`, `restorePageVersion`, `pressPageButton`, `getPageShare`, `setPageShare`, `exportPage` | `api/work.ts` |
| inbox (8) | `getCatchUp`, `getPushKey`, `subscribePush`, `unsubscribePush`, `listInbox`, `updateInboxItem`, `createTask`, `updateTask` | `api/account.ts`, `worker.ts` (CORE_HANDLERS), `api/work.ts` |
| vault (6) | `listVault`, `putVault`, `deleteVault`, `getOnePassword`, `connectOnePassword`, `disconnectOnePassword` | `worker.ts` (CORE_HANDLERS), `api/settings.ts` |
| payments (7) | `getPayments`, `linkWallet`, `setSpendLimits`, `getFinance`, `linkBank`, `completeBankLink`, `unlinkBank` | `api/settings.ts` |
| channels (7) | `getChannels`, `createTelegramCode`, `slackInstall`, `createSlackChannelCode`, `linkSlackDms`, `updateChannelLink`, `deleteChannelLink` | `api/settings.ts` |
| billing (7) | `listUsage`, `getBilling`, `subscribe`, `cancelSubscription`, `topUp`, `setSpendingLimit`, `setAutoTopUp` | `api/work.ts`, `api/settings.ts` |

Paths outside the route table, kept in today's order in `bots-api` (from
`worker.ts:510-607`): sandbox panel host, the cross-origin refusal for `/api`
and `/auth`, `/health` (kept; `/healthz` and `/readyz` added), `/auth/*`,
`/hooks/*` (Stripe, GitHub, Telegram, Slack, Composio, `/hooks/w/<id>`, and the
new `/hooks/email`), `/p/<token>`, `/api/computer/screen/<token>`,
`/api/desktop/<account>/link`, `/api/socket`, `/api/files/<id>/content`,
`/api/mcp/callback`, `/api/coding/credential`, `/api/coding/status`,
`/api/favicon/<host>`, `/__dev/session`, `/__dev/delete`, `/__dev/seed`
(development only), `/api/bots/<id>/socket`, then `/api/*` through the route
table, then static assets with the SPA fallback. The desktop renderer's CORS
answer (`worker.ts:613-628`) wraps the same paths.

## 9. Runtime design (phases 1-3a)

### 9.1 `packages/durable/src/storage/postgres`

A separate, reviewed change in `packages/durable`, next to `storage/sqlite`.

- Implements `Storage` (`types.ts:1328`) over a `pg` pool, with the same nine
  tables as `storage/sqlite/schema.ts`, each with a leading `storage_key`
  column, so one schema serves every bot. `mintId` takes a per-key counter row
  `FOR UPDATE`, which keeps IDs increasing per storage across reopen as the
  contract requires.
- `commit(batches, receive)`: one transaction per batch in order; `receive`
  is called synchronously after each batch commits, and a rejection means the
  outcome is unknown (connection lost before the commit answer), as the doc
  comment specifies.
- Proven by `registerStorageConformance` (25 cases) against a throwaway
  Postgres from the compose file, before any bot uses it, plus the existing
  `sqlite-storage.test.ts` scenarios that are not SQLite-specific.
- No `@prisma/*` import: durable stays free of the app's database layer. The
  adapter takes a small executor interface; `bots-db` hands it a `pg` client.

### 9.2 `bots-db` primitives

- `withLease(prisma, key, { ttlMs, renewMs }, work)`: inserts or takes over an
  expired `leases` row with a fencing token, renews it while `work` runs,
  passes the token to writes that must be fenced, releases at the end.
- `inAccount(accountId, fn)`: a transaction that first runs
  `SET LOCAL app.account_id`; `asSystem(label, fn)` the audited bypass.
- `publish(topic, payload)` after commit, `subscribe(topic)` over one
  dedicated `LISTEN` connection per process (a direct connection, rule 8).
- `readJsonColumn(schema, value, where, mode)`.

### 9.3 Running a bot

- `wakeRun(botId)`: after the commit that made work due (a message, an answer,
  a routine fire, a webhook), the process tries `bot:<id>`. If it gets it, it
  opens the harness from durable storage, installs the bot's tools, arms
  `bot-alarm:<id>` and calls `harness.resume()`, which runs the work. If
  another process holds it, that process gets `NOTIFY bot-work:<id>` and picks
  the input up; a message during a run steers it (today's `whenBusy`
  behaviour, unchanged).
- The holder keeps the harness open while the bot is active and for a short
  idle period after, then closes it and releases the lease.
- `bot-alarm:<id>` fires in `bots-worker`; its handler takes the lease and
  runs what `alarm()` runs today (4.3).
- Recovery: each worker scans every 30 s and at startup for bots whose durable
  tasks are live but whose lease is expired, and wakes them.
- Shutdown drains: stop taking leases, let the current harness step finish,
  close harnesses, release leases.

### 9.4 Proofs for phase 2 (tests)

- Two processes over one Postgres: a bot's run executes in exactly one, and a
  message sent to the other process reaches the run.
- A process killed mid-step: another process takes the expired lease and the
  run resumes from its last committed step.
- An approved "neither" action whose send was interrupted is not sent again
  (its state is `unknown` and the bot reports it), and a "reconcilable" one
  checks before resending.
- `bot-alarm:<id>` replaces itself: three re-arms leave one job at the
  earliest time.

### 9.5 As built (phase 2, 2026-11-20)

Where the build differs from 9.1-9.4, and why:

- `storage/postgres` (`packages/durable`, its own commit): one transaction per
  `commit()` call, as the SQLite storage, not one per batch; the batches before
  a refused one still stand. The metadata row is locked first, so two commits
  of one key never interleave. The schema is exported
  (`POSTGRES_SCHEMA_VERSIONS`) and applied by `bots-db`'s migration
  `0002_runtime`, verbatim (`durable-schema.test.ts` holds the copy equal).
  Conformance: all 32 cases, also across reopen, on a real Postgres; CI's
  durable job now has one (`DURABLE_TEST_POSTGRES_URL`).
- `withLease` and the other primitives run on `pg`, not Prisma: the harness
  storage, the fanout and graphile already hold `pg` pools, and Prisma's
  client stays for the topic tables of phase 3. `bots-db` may import
  `@knightcode/durable/storage/postgres` (owner, 2026-11-20).
- Row-level security on the durable tables goes through `durable_storages`
  (storage key to account), since durable's rows carry no account. Every
  harness statement runs in a transaction that sets `app.account_id`, and
  every harness commit checks the run's lease in that transaction
  (`assertLeaseHeld`), so a process that lost its lease commits nothing late.
- A bot's input crosses processes as a `bot_inputs` row plus a signal on
  `bot-work:<id>`; the holder submits it with its request id, so a retake after
  a crash never places it twice (`wakeRun`, `takeInputs`). A message that
  arrives while the model is writing its final answer is placed at the run's
  final boundary and starts the next generation (durable spec section 6): it
  is answered in the same conversation, one generation later, not mid-answer.
- The harness gets `onWake`, so it arms no timer of its own: the runner arms
  one for a bot open here (`wake.at`) and the `bot-alarm` job covers a closed
  bot. Without that timer, a bot resumed after a crash sat in its retry backoff
  for ever (found by the resume test).
- The "neither" proof is the harness's own: a tool that is not replay-safe and
  was cut off mid-execution gets an `interrupted` error result after the
  restart and is not run again. The action records of design section 24
  (pending/sent/confirmed/unknown) arrive with the actions topic in phase 3b,
  and their reconcilable case is tested there.
- Live frames: the holder appends each delivery to `bot_frames` and signals
  `bot:<id>` with the version; any API process's socket reads what it has not
  sent. `since` catch-up reads the same rows (kept window: 500 versions). The
  UI hub and the desktop link sockets are served from the same `ws` server in
  phase 3a; phase 2 serves the bot socket, with tickets refused until then.
- The desktop relay (7.3) is built and tested now (`packages/bots-adapters/src/
  desktop`); the desktop socket that holds it arrives in phase 3a.

Tests (all against Postgres, skipped without it): durable 67, bots-db 18
(row-level security, leases, fanout, harness storage), bots-adapters 10 (one
runner per bot, a steered message from another process, resume after a crash,
no resend of an unsafe action, idle close, drain, the alarm job; the desktop
relay's streamed reply, exec result, holder death and the unlinked case),
bots-api 12 (health, the bot socket across processes, `since` catch-up, the
`ws` endpoint), bots-worker 3.

### 9.6 Phase 3a: the first working slice (owner's choices, 2026-11-20)

The unchanged web app, against `bots-api`, for: sign in, choose a handle, see
the account and the bot list, create a bot, send a message, watch the reply
stream, steer a run with a second message, Stop it, reload and find the
thread, and a killed process resuming the run.

- Sign-in: email code, GitHub and Google, with sessions, tickets and the
  handle (`src/auth/*` copied). Passkeys and the desktop code exchange come in
  3b with their topics. The email code needs mail: until the mail port lands
  (3b), `/auth/email` answers "email_unavailable", as today's Worker does
  without its binding.
- Models: the fake model server (`apps/bots/test/fake-model-server.ts`),
  offered as the provider `fake` by `BOTS_DEV_MODEL_URL`/`BOTS_DEV_MODEL_IDS`,
  as the real-backend browser test does. No real provider, no tokens. Provider
  sign-in, keys and the sealed credential store come in 3b (vault and secrets).
- Routes: the slice's answer for real; every other route answers
  `501 not_implemented` until its topic lands, so a screen outside the slice
  shows the UI's usual load error and nothing pretends to work.
- Sockets: the UI's one socket (`/api/socket`, the hub) carries account events
  and every subscribed bot's frames. On Node the hub reads a bot's frames from
  `bot_frames` (9.5) when the fanout signals the bot; submit, stop and answer
  go to `wakeRun` and the run, on whichever process holds the bot.

Slice routes: `getAccount`, `updateAccount`, `claimHandle`,
`listSignInMethods`, `issueTicket`, `getOnboarding`, `getCatchUp`,
`listProviders`, `listModels`, `listBots`, `createBot`, `getBot`,
`updateBot`, `archiveBot`, `restoreBot`, `markUnread`, `setSections`,
`listTemplates`, `getHistory`, `listRuns`, `stopRun`; plus `/auth/*` (email,
GitHub, Google, sign-out), `/health*`, `/readyz`, `/api/socket`, the bot
socket, `/__dev/session` and `/__dev/delete` (development only), and the web
app's static files with the SPA fallback.

#### As built (phase 3a)

Where the build differs from the above, and why:

- `bots-core` gained the topics `auth` (accounts, sessions, tickets, email
  codes, GitHub and Google, the handle), `account` (record, profile,
  checklist, sidebar documents, deletion), `bots` (settings with history,
  create/list/update, the bot's agent extension, models) and `threads` (the
  live view and reply tags, copied unchanged; history read back from stored
  frames). Each takes a scoped `Sql` from the `Database` port
  (`bots-ports/src/sql.ts`); `bots-db`'s `scopedDatabase` implements it over
  `inAccount`/`asSystem`. `bots-db` may import `bots-ports` as types.
- Migration `0003_accounts_and_bots`: the account and sign-in tables, `bots`,
  `bot_meta`, `bot_settings(_history)`, `account_docs` (the user object's
  documents) and `account_events`, all with row-level security; sign-in
  tables without an account are system-scope only.
- Account events cross processes like frames: a row in `account_events` plus
  a signal on `account:<id>`, read by every API process with a socket of that
  account. A bot's status lives in `bot_meta` (written by whoever holds the
  bot), so any process can list bots without asking the runner.
- The bot host (`bots-adapters/src/bots`) runs in every process that holds a
  bot, api and worker alike: it installs the bot's extension, writes the live
  view to `bot_frames` (each write awaited, so a fast stream folds into fewer
  frames), and records status and the newest reply. Both bots-api and
  bots-worker run bots: work starts where it is created (rule 1), and the
  worker takes over through recovery and the alarm job.
- `wakeRun` carries `stop` and `configure` (a model change) besides inputs,
  so Stop and a new model reach whichever process holds the bot.
- A subscribe to a bot with no stored view (a new bot) opens it, so its
  first full view is written; the Worker's object did this on its own.
- Model auth never reads the server's environment or files: those would be
  the operator's keys, offered to every account. Until the vault (3b) no
  account has credentials, so only the development provider `fake` answers.
- The template gallery is imported from `@knightcode/bots-ui/templates`, as
  the Worker does; one allowlist entry with the owner's approval (2026-11-20)
  until it moves to `bots-protocol` in its own change.
- `/__dev/delete` writes the tombstone, waits until no process runs any of
  the account's bots (each is told to stop and its lease taken), then deletes
  the rows in the system scope.
- The desktop link socket is not served yet: the desktop app cannot sign in
  until the desktop code exchange lands with passkeys in 3b, so it moves
  there with them. The relay itself is built (9.5).
- An interrupted answer: when the process dies mid-answer, the part already
  committed stays as an aborted answer and the resumed run answers after it
  (durable spec 5.5); a finished copy of the interrupted answer never appears.

Tests: `apps/bots-api/test/slice.test.ts` drives the slice through two
bots-api processes over one database, with the GitHub emulator and the fake
model server (copied to `test/support`): sign-in, handle, models, create,
another account's 404, the UI socket's streamed reply, a steer, Stop, history,
a killed process's run resumed by the other, and test-account deletion.
`sockets.test.ts` adds the UI socket's frames and events. bots-api 16,
bots-adapters 10, bots-db 18, bots-worker 3; Workers suite 409/411 (the two
known flakes). Checked in the browser against compose (GitHub emulator
sign-in, fake model): handle, model picker, create, streaming, steer, Stop,
reload, and `docker kill` of bots-api mid-answer with the worker finishing
the run.

## 10. Tests

### 10.1 What moves where

| Kind | Files | Tests | Move |
|---|---|---|---|
| Use `runInDurableObject` or `runDurableObjectAlarm` | 38 | 265 | Rewritten to drive `bots-core` functions, `bots-api` routes or sockets; assertions and scenarios unchanged; each listed below with what it still proves |
| Use the pool's `env` or `SELF` only | 18 | 64 | `SELF.fetch` becomes a request to an in-process `bots-api` app (Hono's `app.request`); `env.DB` becomes the test Postgres |
| No Workers helper | 22 | 80 | Copied unchanged |

Files with alarm tests (`runDurableObjectAlarm`), which become tests of the
`bot-alarm` / `computer-alarm` job handlers and of the lease: `bot.test.ts`,
`computer.test.ts`, `deletion.test.ts`, `private-computer.test.ts`,
`review-fixes.test.ts`, `routine-retries.test.ts`, `routines.test.ts`,
`stuck-run.test.ts`.

The Node test setup provides what `vitest.config.ts` gives the pool today: a
fresh Postgres database per test file (from the compose service), an S3 bucket
(MinIO), the emulators from `test/emulators.ts` (unchanged, they already run
in Node), `SESSION_SECRET`, `APP_ORIGIN`, the fake computer provider, the
signing secrets, the throwaway GitHub App key, the VAPID pair, an
`ENCRYPTION_KEY` of 32 zero bytes, and the migrations applied once.

### 10.2 Rewritten tests

Filled in per topic during phase 3b: one line per rewritten test with what it
still proves. A test with no Node meaning gets a test of the mechanism that
replaced it, named here.

## 11. Phase 3b, topic by topic

Each topic lands as its own commit series, in the handoff's order. Every
decision made without the owner is recorded here with its reason, so the
owner can overturn it.

### 11.0 Decisions made during phase 3b

| # | Decision | Why |
|---|---|---|
| 1 | Compose and CI run SeaweedFS (`chrislusf/seaweedfs:4.54`, pinned by digest, `mini` mode) as the S3 bucket instead of MinIO | MinIO stopped publishing its community images in late 2025 (`minio/minio` no longer resolves); the handoff named MinIO only as "an S3-compatible store". SeaweedFS is Apache-2.0, one container, creates its bucket on start and takes its admin key from `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`. Rejected: RustFS (still beta), Garage (AGPL, needs a bootstrap step), our own MinIO build (an AGPL image to maintain). The reference project and the reference project run no bucket in compose: The reference project keeps files on disk unless `OBJECT_STORAGE_BUCKET` is set, the reference project keeps private objects in Postgres. Both conflict with the handoff (stateless app, files in S3) |
| 2 | Files always need a bucket: `S3_BUCKET` is required; there is no disk or Postgres fallback | The handoff fixes files on the S3 API and the app as stateless. A fallback would be a second storage path to test and keep working; self-hosters get the bucket from compose |
| 3 | `ENCRYPTION_KEY` is required at start, like `SESSION_SECRET` | Every file is sealed with the account's data key, wrapped by this key; starting without it would fail on the first upload instead of at deploy time |
| 4 | The account's data key moves from the user object's `data_key` row to `account_keys` (one row per account, the first insert wins) | Two processes may create it at once; `ON CONFLICT DO NOTHING` then re-reading gives both the same key, as the object's `INSERT OR IGNORE` did |
| 5 | A file body is uploaded before its index row is written, outside any transaction | A transaction held open during an upload of tens of MB pins a pooled connection; an upload whose row never lands leaves an unnamed object, as on the Worker, and account deletion removes it by prefix |
| 6 | The S3 provider is adapted from the reference project's (Apache-2.0 header kept): single put up to 16 MiB, multipart above, sockets failing after 60 s idle | A stalled store must not hold a request (and the bot's step) forever; the multipart path is what lets a 33 MB export through |
| 7 | The bot's extension now ships with tool search beside it (`botExtensions` returns `core` and `toolSearch`, as the Worker's does) | `read_knowledge` is deferred, so without tool search a bot could never load it. Bots created before this change keep their stored extension list without tool search: only test data exists (no data migration), so they are left as they are |
| 8 | `/__dev/delete` reports `r2Objects` as the number of objects removed | The Worker's deletion report has that field; the name stays because the report is part of a dev contract the e2e setup reads |
| 9 | Upload size stays uncapped by the server, as on the Worker | The Worker set no cap (only Workers' request limit applied); adding one would change behaviour. Hono on Node has no default body limit. Revisit in phase 5 with the proxy's limit |
| 10 | Provider credentials serialize `modify` with a Postgres advisory transaction lock on `credential:<account>:<provider>`, plus an in-process chain, instead of `withLease` (as section 4.1 planned) | The lock is held by the transaction that re-reads and writes the row, so it cannot be lost mid-refresh the way a lease that fails to renew can, and it needs no lease row or renewal timer for a call that lasts one token request. The chain keeps callers in one process from each holding a pooled connection while they wait. Proved: three callers in two processes cause one refresh; without the lock, three |
| 11 | Website sign-ins: the login stays in the process the page's begin reached; its state is a `sign_in_attempts` row; an answer or cancel from another replica is written to the row and signalled on `sign-in:<account>:<provider>` | Section 4.1's plan, built as written. A plain `withLease` was not needed: a new begin replaces the row's attempt id, and the old process stops when it sees the id change |
| 12 | `guardedFetch` is copied unchanged apart from its header; on Node the DNS-rebinding gap it relied on Workers' egress to close is open until the connectors topic pins connections to the checked address | Only `call_with_secret` uses it so far, and its target is the credential's own HTTPS origin. Closing the gap needs an undici dispatcher with a checked lookup (The reference project's pattern); it belongs with the connectors topic, which has many more callers. Carry-over |
| 13 | Refusals the client can act on are bots-core error classes (`ProviderError`, `VaultInputError`, as `BotError`), mapped to HTTP once in bots-api | Runtime rule 10; the Worker threw `HttpError` from `user/provider-fields.ts`, which bots-core cannot import |
| 14 | Sign-ins write a security-log line (`Signed in on the web`, `... with GitHub/Google`), as the Worker's `noteSignIn` did; a failure to write it is logged and never stops the sign-in | Same behaviour as the Worker |
| 15 | Approvals are consumed under a row lock (`SELECT ... FOR UPDATE`); a delivery first claims its action with a conditional UPDATE that also sets `sending_until` (5 min), and every other delivery leaves a claimed action alone until the claim settles or lapses | The Worker's guarantee came from one object per bot serializing deliveries; here an answer, the bot's own run and the backup job may deliver from different processes. A plain state check was not enough: the first test run sent a reconcilable action twice, because a second delivery read it mid-send and its adapter's check said "not done" yet |
| 16 | The backup delivery is a graphile job `action-delivery:<bot>:<action>` queued after the commit that approved the action, due 2 min later, removed when the action settles, re-queued while it may still be sent; a `neither` action left unknown is never re-queued | Runtime rule 2 and section 4.3's `OUTBOUND` row. Queued after the commit rather than in it: graphile's adder uses its own connection, and a job that fires for an action not yet committed would find nothing |
| 17 | A card change (approval asked or answered) is a fanout signal `bot-cards:<bot>`; the process holding the bot re-reads its cards and sends the change | The answer may land on any replica; only the holder writes the bot's frames |
| 18 | Without its provider, `email.send` and `github.comment` settle as failed ("email sending is not set up", "The GitHub App is not set up.") and the bot is told, as the Worker did without its mail binding or GitHub App; the real adapters land with channels (mail) and the GitHub source-control provider | The gate and the card work now; delivery waits for the provider topics |
| 19 | Routine grants (`runGrant`) answer none until routines land; every run is treated as the owner's | Grants come only from routines |
| 20 | Every connector request on Node goes through `publicOnlyFetch` (bots-adapters/src/network): `guardedFetch`'s policy takes a `fetch`, and this one is an undici Agent whose lookup refuses any private address the connection itself resolves; hosts in `allowPrivate` (only the MCP emulator, from EMULATE_MCP_URL) pass. `undici` is allowed in bots-adapters' shared code | Closes decision 12's gap (DNS rebinding: a name that answered public when checked and private when connecting). Adapted from the reference project's `createAddressCheckedLookup`. Proved: removing the check lets a rebinding name reach a loopback server, and the test fails |
| 21 | Composio sits behind a port (`IntegrationProvider`, bots-ports) and its client is the `integration/composio` provider; D1's `composio_accounts` is `integration_accounts` (with `seq` for the Worker's rowid order) | The layout rule (vendor names out of core and table names); section 5.1 planned the rename |
| 22 | Composio's app list is one stored copy in `global_docs` (system scope only), refreshed after 10 minutes behind the caller, instead of each user object's own copy | Every process and account reads the same list; it is the same for all accounts. A refresh runs once per process at a time |
| 23 | The plugin index is the global `plugin_catalog` (readable by every account, written only in the system scope) and the Worker's daily cron is graphile's crontab `17 4 * * * plugin-index` in bots-worker | Section 4.3's plan |
| 24 | A revoke Composio did not answer is a `connector-revoke:<account>` job, retried every 10 minutes until it goes through, instead of the user object's `revoke-pending` flag and alarm | Any process may disconnect; the job runs wherever the worker is. The disconnect itself never waits for Composio, as on the Worker |
| 25 | A bot's app tools and apps section are part of its own extension (`bots-core`), built again from Postgres and installed under the same name when any process signals `bot-tools:<bot>` (`setBotApps`, an approved `use_app`) | As the Worker's `#installTools`. A separate extension was tried first: a bot whose stored agent predates it never selects it (durable resolves the stored extension list by name), so the apps must ride in the extension every bot already has |
| 26 | The sandbox origin for MCP App panels is a setting (SANDBOX_ORIGIN), defaulting to `sandbox-<app host>` as on the Worker; a request whose Host is the sandbox's gets only `/panel/<token>`, everything else 404 | The Worker's routing by host, kept. An app reached by IP address has no sibling name, so it must set SANDBOX_ORIGIN, and start fails saying so. The web app frames https panels only (`isAllowed`, unchanged), so the plain-http local stack serves the panel but the app does not frame it |
| 27 | A plugin's own skills and helper presets on connect, and the app events routines listen for (`listAppEvents`, trigger sync, Composio's notices), wait for the skills and routines topics; `listAppEvents` and `listHelperPresets` answer empty lists until then | They write skills and routine triggers, which those topics own. Carry-over |
| 28 | Mail goes through a port (`MailSender`, bots-ports) with one provider, Cloudflare Email Service's REST API (`email/cloudflare`); the settings use phase 1's names (MAIL_PROVIDER, MAIL_DOMAIN, CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_EMAIL_API_TOKEN), and a MAIL_PROVIDER other than `cloudflare` stops the start | Section 4.6's plan. SMTP and Resend are named in `.env.example` but nothing asked for them yet; failing at start beats a silent no-mail. Without a token, sign-in codes answer `email_unavailable` and a bot's mail fails "email sending is not set up", as the Worker without its binding |
| 29 | A chat waiting on an answer is a `channel_replies` row keyed by the input's request id; the submission it becomes is filled in by the runner's new `onAdmitted` hook, wherever the input is taken | The Worker knew the submission at once (it submitted in the object). On Node the holder admits the input, possibly in another process; the hook is the one place every admission passes (`wakeRun`'s direct take and the fanout's) |
| 30 | A chat whose run stopped for a card joins the run the owner's answer starts even when the answer came first (`after_card_submission` in `bot_meta`) | Found by the test: the owner answered the card while the stopped run was still ending, so the note's run was admitted before the chat was marked as waiting, and its answer never reached the chat. The Worker had the same window (`#replyAfterCard` found no row yet) |
| 31 | The mail cap's check and record run under a lock on the account's `mail_health` row | The object and D1 serialized them; two processes could otherwise both take the 50th new recipient. Proved: 51 concurrent sends, exactly 50 go |
| 32 | The owner's own message (from the app or their own chat) clears the run's outside mark when the bot is idle (`ownerSpoke`) | The Worker did this in submit and channelMessage; on Node the app's submit only noted the owner's request, so after one web page (connectors' `use_app`) or mail the bot stayed marked as outside for good. A gap from topics 3 and 4, fixed here |
| 33 | Inbound mail is `POST /hooks/email` with the forwarding Worker's signature: HMAC-SHA256 hex of `<timestamp>.<body>` with INBOUND_MAIL_SECRET, within five minutes; the Worker is `infra/bots/email-ingress` (built, not deployed) | Section 7.1. Signed like Slack's events (the timestamp inside the signed text), so a captured delivery cannot be replayed later. Deploying it and the catch-all wait for the owner (phase 6) |
| 34 | Chart pictures render in bots-adapters (`channels/charts.ts`) with the same resvg wasm and fonts, read from the installed packages; `@resvg/resvg-wasm` joins `pg` and `undici` as shared code the boundary check allows | A renderer with no service behind it is no vendor SDK. bots-core keeps the pure SVG (`chart-svg.ts`) |
| 35 | Slack's install callback is `/auth/slack/callback` in bots-api; it records `slack_teams` and keeps the app's token in the account's credentials as `slack:<team>` | Same rows and names as the Worker |
| 36 | A bot's address is claimed in the create and rename routes, in the same transaction; `botEntity` reports the newest address | The Worker did both in api/bots.ts and BotObject. A bot renamed by itself or its manager claims its address with those topics |
| 37 | The bot's alarm stays one job, `bot-alarm:<id>` (runtime rule 5), armed from the database: the holder stores the harness's wake in `bot_meta` on every change, and any process arms the job from it and the routines' deadlines (`rearmBot`). The bot-alarm job fires the due routines and retries itself (`fireDue`), wakes the bot, and arms again | A routine edited on one process must move the alarm, and only the holder knows the harness's sleep; storing the wake keeps one job and one "earliest wins" rule without opening the bot |
| 38 | A routine fires as a bot input with its grant (`BotInput.grant`); every admitted input is recorded in `run_inputs` by the runner's `onAdmitted`, and the run's grant is read from the holder's harness (`runner.held`) | As the Worker's `#admitted` and `#runGrant`; the gate that needs the grant runs in the holder, where the model's calls are made |
| 39 | Until billing lands, every account may run routines | The Worker refused them only for a lapsed plan; no account has a plan on Node yet. Carry-over to billing |
| 40 | A routine paused after three failures says so in the chat; the inbox item and the push notice wait for the inbox topic | Carry-over |
| 41 | Email routines run on the forwarding Worker's raw mail: `/hooks/email` hands a mail to the bot's email routines first, and to its thread only when none fired, as the Worker's email handler did | Same order as the Worker |
| 42 | A firing commits the bot's input, its outside mark and the run that advances the schedule in one transaction, and the bot is woken after the commit; `fireDue` claims due routines and retries with `FOR UPDATE SKIP LOCKED` | Found in the browser check: firing woke the bot, whose wake re-armed the alarm while the first job ran, so graphile started a second job for the same key that saw the routine still due; one reminder recorded four runs (the bot answered once: same request id). The Worker's order (input, then schedule) relied on the object running one alarm at a time. Proved: three `fireDue` at once record one run, and three without the lock |
| 43 | App-event registrations are reconciled by `AccountConnectors.syncAppTriggers`, after a routine's app events change (routes, the bot's tool, a routine paused after failures), after a sign-in completes and before a disconnect; a failed reconcile queues `app-triggers:<account>`, which the worker runs until it goes through | The Worker's `syncAppTriggers` and its pending flag and alarm; the job is decision 24's pattern |
| 44 | Composio's notices: an expired sign-in sets the app to "reconnect" (only its current sign-in counts); the inbox items for both notices wait for the inbox topic | Carry-over |
| 45 | The GitHub App is one setting group (`eventSettingsFrom`): its webhook (`/hooks/github`), installations bound to the installing user's account in `source_control_installations`, and `github.comment` posted as the app (`providers/source-control/github`), which replaces decision 18's "not set up" when the app is configured | Decision 18's carry-over, done with the source the comments answer |
| 46 | The bot's status and newest-reply events are written before its alarm, chat replies and routine outcome are settled at the end of a run, and the routine outcome no longer depends on channels being set up | Found by the full suite: the sidebar's events waited behind that bookkeeping, and the slice test's one-second wait for them failed under load |
| 47 | The API suite runs at most four test files at once (`maxWorkers`) | Each file starts two or three API processes with their own pools; on a 16-core machine the test Postgres reached its 100 connections (measured peak 102) and tests failed at random with 500s and timeouts |
| 48 | Notes and history search use Postgres full-text search: a generated `tsvector` (the `simple` configuration, words as typed, as FTS5's default tokenizer) with a GIN index; a query matches any of its words; keyword scores are `ts_rank`, turned into the best match's share as FTS5's bm25 was | Section 5.1's plan; no second search engine |
| 49 | The runner's input hook became `InputHooks` (`beforeSubmit`, `onAdmitted`), given by the host: recall runs in `beforeSubmit`, for inputs that carry the owner's own words (`BotInput.recall`) | Recall writes its entry ahead of the message, so it must run where the harness is open, just before the submit; the Worker recalled only for the owner's own messages |
| 50 | After a run the holder extracts notes and runs the daily consolidation with the bot's own model, outside any transaction (the helper call), writing in one; `extracted_through` and the run count are in Postgres | As the Worker until settings carry a memory model; a long model call must not hold a pooled connection |
| 51 | A note waiting for the owner, and the waiting note's inbox item, wait for the inbox topic; the note itself is stored and hidden from the bot as on the Worker | Carry-over |
| 52 | Meaning-based search stays off until an embedding setting exists, as on the Worker (keyword search only); embeddings are stored as JSON when an embedder is given | Section 5.1 (no pgvector) |
| 53 | A skill's files are `bytea` rows in `skill_files`, stored with the skill in one transaction; the limits (1 MB a file, 100 files, paths inside the skill's folder) are checked before any write | The Worker kept them in the user object's SQLite; a skill and its files are added together or not at all, as there |
| 54 | Every indexed plugin is a catalog entry, also one with only commands, skills or agents; a plugin's files are read before the transaction that stores its skills and helper presets | The Worker's user object listed every row of `plugin_catalog`; the copy had kept only plugins with a server, so a skill-only plugin could not be connected (found by the plugin-parts test) |
| 55 | When a bot's harness opens, the extensions its stored agent lacks are added with `configure` | Found in the browser check: the stored agent keeps the extension list of the bot's first open, so a bot made before tool search existed (Echo, phase 3a) was never offered `tool_search` and could not load any deferred tool |
| 56 | Pages, their versions and share links are Postgres rows; a page's share token is read in the system scope (`/p/:token`, before an account is known), and deleting a page removes its versions and link by foreign key | Section 5.1's plan; D1's `shared_pages` joins the account's tables |
| 57 | A routine's run that ends with a reply refreshes the account's widgets that read that routine, after the routine's outcome is settled; `routineOutcome` returns the routine whose run ended | The Worker refreshed them when the bot's run ended (`refreshRoutineWidgets`), with no model call |
| 58 | A page button that runs a routine runs only a routine of the page's own bot (as the Worker's bot object found it), through the same path as the routines' test run | The Worker's `pressButton` was a method of the page's bot |
| 59 | The inbox, tasks, suggestions, push subscriptions and held pushes are account rows; when the owner was last active and whether previews are allowed are account documents; held pushes go out from the worker's `push-flush:<account>` job, due when the owner's activity runs out | Section 5.1's plan (`account-alarm` there; one job per purpose, as the other topics' jobs) |
| 60 | A bot's needs-you, wherever the client reads it (its entity, `bot-status` events), is its sidebar flag or an open approval, question or takeover item | The Worker's `sidebar()` and `#pushNeedsYou` |
| 61 | The UI socket records the owner's presence at most every 15 seconds, for frames the owner sent (not a resuming subscribe or an unsubscribe) | The Worker's bot object did this on its socket |
| 62 | A note waiting for the owner adds its inbox item in the transaction that writes it, once while it waits; keeping or deleting it settles the item | The Worker added an item on every write of a waiting note (its `onPending`), so a rewrite made a second one |
| 63 | A suggestion's answer finds its bot from `suggestions_made`, then its card | The Worker's route was a method of the bot object |
| 64 | A group's run holds the lease `group:<id>` for as long as its turns take; a message sent while one runs is not taken, as on the Worker (which kept one run per group in its user object); whether a run goes on is read from the lease | Section 3's plan; a second process cannot start a second run of the same group |
| 65 | A group chat is sent whole (a `view` frame) on each `group:<id>` signal, as the Worker's hub sent it; the owner's message in it starts the run without holding the socket | The Worker's group frames were whole views too; a run takes minutes and the socket keeps serving |
| 66 | A member's group turn is one model call (the bot's own model, as the memory helper calls it), outside any transaction | The Worker's `groupTurn` |
| 67 | A bot message's request is recorded under its input's request id and gets its submission when admitted; the result goes back when the receiving bot's work ends | The Worker recorded it after its submit returned; on Node the input is admitted later by the holder |
| 68 | message_bot refuses files until the computers topic: it says so and sends nothing | The files are read from the sender's computer |
| 69 | The management tools are offered through the conversation's tool filter, which the holder sets before each input it submits (a manager bot, not a routine's run, no outside mark on the run); each tool also refuses once the run's outside mark is set | The Worker changed the filter in the object the moment outside text entered; on Node the mark is written by whichever process took the text, and the holder only sees it at its next input |
| 70 | manage_group takes `rules` and does not store them | The Worker stored them in a column nothing read |
| 71 | An approved model change reaches the managed bot as a queued `configure` input, taken by its holder or when it next opens | The approval may be answered on a process that runs no bots |
| 72 | start_helper's card is the host entry `helper-<child id>`, changed in place; a helper gets the bot's extension's tools at the call, less the excluded ones | The Worker's card and `this.tools()` |
| 73 | The plan, its dates, the Stripe customer, refunds already taken back and the country are one account document (`billing`), changed under its row's lock; the balance row is locked for every reserve, settle, grant and refund, and the journal row is written in the same transaction | The Worker's user object ran one change at a time; two processes reserving at once must not spend the same credit |
| 74 | A bank link's access token is sealed with the account's data key on its own `bank_links` row | The Worker kept it among the model providers' credentials, where it would list as a provider |
| 75 | Every answer to an approval goes through `answerApproval`, which refuses a purchase unless `verifySpend` confirms the owner's passkey for that approval's digest; the signature check is the `passkey/webauthn` provider; the `passkeys` table is in `0015_billing`, registering passkeys arrives with the account topic | One place for every answering path; a vendor library belongs in a provider |
| 76 | A purchase keeps only its credential's id (`purchases.credential_id`, migration `0018_purchase_credentials`); fill_card fetches the credential from the provider by that id when it types it, in whichever process runs the bot | Superseded the first answer (the delivering process's memory), which the bot's holder could not read. As the reference project: the wallet reveals a card at the moment of use, and nothing stores its number |
| 77 | A bank link's next month is paid by the `bank-renewal` job, one per account (job key `bank-renewal:<accountId>`), armed for the next link due or the grace's end | The Worker renewed them from its user object's alarm |
| 78 | A run's usage is recorded when its work ends, from the provider responses the holder saw, a routine's run under its routine | As the Worker (in memory: a process dying mid-run loses that run's partial usage) |
| 79 | Deleting an account deletes its plan's Stripe customer and the wallet the owner linked | The Worker deleted the plan's and each bot's own wallet customer but missed the account's wallet; Node has no per-bot wallets |
| 80 | A lapsed plan stops routines (decision 39 closed): a firing is dropped, and a test run answers 402 | The Worker dropped the firing; its test run would have answered "ran too often" |
| 81 | An account's country is the billing address's country Stripe reports at any completed checkout (the plan, a top-up, the wallet link); until one completes, payments and bank data stay off | The payment provider's word, as the reference project's wallet takes the card's billing country; a request's IP address would guess. The Worker set it only in the development seed |
| 82 | Coding runs are `coding_runs` rows with their bot; a run moves on in one conditional update, so a finished run never moves again whichever process a late report reaches | The Worker's bot object ran one change at a time |
| 83 | The run's two routes (`/api/coding/credential`, `/api/coding/status`) are mounted before the session routes and accept only a genuine, unexpired run token for a live run of the token's bot | As the Worker; on Node the live check is a row read, so any process answers |
| 84 | Building and testing coding runs comes before the computers topic: starting a run on the computer (its hold, the detached script), stopping its process, renewing its hold and the two-hour limit arrive with computers, and so does offering start_coding_task (built in bots-core); Stop ends the run here and nothing more is pushed | The script runs on the bot's computer; a tool that always failed would only mislead the model |
| 85 | GitHub's pull-request close reaches a coding card through `githubDelivery`'s `codingPull`, parsed from the hidden marker, and only for an installation of the bot's own account | The Worker's closeCodingCard |
| 86 | A suggestion's inbox item is written in the transaction that writes its card, and a routine paused after its failures in the one that pauses it; afterwards only needs-you, the cards and the push are signalled | They were two transactions (topics 6 and 9), so the inbox could lag the card or the pause; `inbox.test.ts` and `routines.test.ts` caught it under load |
| 87 | Raw routes (the hooks, the coding run's two routes) live in `app.ts`; only `routes.ts` imports the route modules | A route module imported ahead of `routes.ts` is still loading when `routes.ts` spreads its handlers, so in the bundled image they vanished (`getCodingSettings` answered 501; found in the browser) |
| 88 | A computer's start, sleep, budget check and alarm each run under the lease `computer:<name>`, waiting up to two minutes for another process's step; steps in one process chain | The Worker's object ran one at a time and shared one start between acquisitions (`#starting`); two bots waking it together must start it once, with one reservation |
| 89 | A computer's timer is the `computer-alarm` job (key `computer-alarm:<name>`), armed for its next due time and removed while it sleeps | The object's alarm |
| 90 | The provider is made for each step by a factory; E2B's sandbox, the bridge token and the boot environment are the computer's stored values (`computer_meta`), read once per step | The object read them from its own SQLite, synchronously |
| 91 | The bridged base is bots-adapters' shared code; each provider opens the bridge's WebSocket itself (`ws`, which sends the bridge and E2B traffic tokens as headers) | Workers' fetch upgrade carried headers, Node's built-in WebSocket cannot; a vendor library belongs in a provider |
| 92 | While a bot's command channel is open the holder renews its hold every five minutes, and only a hold it still has; once its work ended and it let go, an idle channel never takes the computer again | The object renewed open channels' leases at its alarm; on Node the channel lives in the process holding the bot. Re-taking a released hold kept an idle E2B computer awake for good |
| 93 | Once outside text is in a run, each computer tool asks first (`computer.use`, one card for calls side by side, an old card retired); allowed, the run keeps the computer until the owner's next new run; a no tells the bot | As the Worker; the denial note is sent by `answerApproval`'s route |
| 94 | graphile-worker gets a pool the jobs provider owns: it keeps an error listener and is ended, awaited, after graphile releases | graphile removes its own pool's error listener before an unawaited `end()`, so a connection Postgres closed during shutdown crashed the process (seen as the API suite's unhandled 57P01) |
| 95 | Docker computers run under a supervisor (`infra/bots/src/supervisor/`, one more entry in the bots image, compose's `docker-computers` profile), the only process with the Docker socket; it calls the Engine API with `node:http` over the socket | The handoff's phase 4, pulled into topic 14b. `dockerode` brings `ssh2` and its native install script for what is six endpoints |
| 96 | One network per computer, joined only by the supervisor, which proxies the bridge's requests and its env WebSocket (the upgrade replayed, then bytes both ways) behind its own token; the bridge keeps its token check | Computers never reach each other or the server's services. Docker's default address pools allow about 30 networks; a larger server widens them in `daemon.json` |
| 97 | A computer container: 2 CPUs, 6 GiB, 4,096 processes, 1 GiB shared memory, an init, `NET_RAW` and `MKNOD` dropped, `no-new-privileges`; egress rules stay the image's own (netguard) | The hosted size. Raw sockets would go around netguard, which sees only `connect()`. Netguard is preloaded, so a static binary is not covered, as on the other providers; a host firewall rule for computer networks is carry-over to packaging (phase 5) |
| 98 | Stopping removes the container; no snapshots, so a wake restores the save's archive | The Worker's Containers provider was disk only too; a commit per save would fill the host's disk with images |
| 99 | The Containers provider is not ported | Node never had it; the Worker's copy goes with the Worker in phase 8 |
| 100 | Screen URLs are issued by the computers' screens (bots-adapters `computer-screens.ts`), not the provider; the provider gives the VNC stream (`vnc`, a small channel) and noVNC's modules (`screenModule`) | The Worker's providers only called back into the computer object for the URL; on Node the API process issues and serves screens |
| 101 | Revoking, sleeping, Stop and a control change publish on the fanout topic `computer:<name>`; each open screen re-reads its grant's revocation, the computer's state and who holds control, and closes when revoked or asleep | Screens are served by whichever API process the browser reached; the Worker's object held them all in memory |
| 102 | An open screen outlives its URL's five minutes: it closes on revocation or sleep, not expiry | As the Worker (its expiry was checked only on open) |
| 103 | A visible screen renews its own hold every five minutes; a viewer's hold goes when its page is hidden, the owner in control keeps theirs until it lapses | The Worker renewed live screens at its alarm; on Node the alarm runs in the worker, which cannot see the API's screens |
| 104 | VNC bytes that arrive before the screen listens are kept for it | x11vnc greets as soon as it is reached; a channel that dropped them left the viewer waiting forever |
| 105 | Maintenance is the stored job (`maintenance_job`) the `computer-alarm` job runs under the computer's lease at once; a stored job is always due now, so nothing postpones it, and a rerun after its save does not save again | The Worker's alarm ran it the same way |
| 106 | A job's rebuilt machine is filled from the save without the start's resume or snapshot paths; a computer that slept when Update, Recover or Reset began is stopped again afterwards | The Worker's `#start(true)`. The Worker left that machine running while its state said stopped; on Docker nothing would ever stop it |
| 107 | The bot's own tools are bots-core's: `set_status`, the web tools (bots-adapters' public-only transport under the guarded fetch), `help` (the help documents as strings, copied from `apps/bots/docs/help`), and `update_bot` (applied in the account's scope; a new model or thinking level is queued as a `configure` input, a power turned off rebuilds the tools, a new name claims its address) | As the Worker's tools/catalog.ts. The route's own settings change now rebuilds the tools too, which Node had missed |
| 108 | The repeat guard is one per build of the bot's extension | The Worker reset it at each run; on Node the extension is built when the bot opens and again when its tools change |
| 109 | A bot's export reads its chat from its stored view (the frames), not the conversation's model entries | The API process may not hold the bot; the view carries every message with its role and text |
| 110 | A recipe's setup skill, when the importer asks to run it, reaches the new bot as a note that starts it (`tellBot`) | The Worker submitted it as the owner's message from inside the bot object |
| 111 | Passkey challenges are a system-scope table (`0019_passkey_challenges`); the ceremonies' WebAuthn calls are the passkey provider's | As the Worker's D1 table; a sign-in's challenge has no account yet |
| 112 | Deleting an account (its route and the development one share it) also destroys every computer the account ran | The Worker destroyed its computer object's machine; on Node a computer is rows plus a machine at the provider, which outlive the rows otherwise |
| 113 | Clearing a chat is done in the account's scope (approvals expired, card inbox items closed, `cleared_at`) and a `clear` input the holder applies (the conversation reset); refused while the bot works | The Worker did it all inside the bot object; the conversation lives with whichever process holds the bot |
| 114 | Reactions are a bot's `reactions` meta (shown through the view extras) and, for groups, the account document `group-reactions` | The Worker kept them in the bot object's meta and the user object's state |
| 115 | A one-task secret's id is kept in the bot's `once_secrets` meta when its card is answered, and the secrets are deleted when the bot's work ends (the host's `onWake`) | The Worker deleted them at the run's end |
| 116 | The fall-back to backup models runs in the holder at the run's end, before a routine's outcome; a run that carried on leaves the outcome to its next end | As the Worker's onWake. Node had shown nothing when a run's model failed; it now says what failed, as the Worker did |
| 117 | The desktop's socket is served by a bots-api process, which holds the relay's lease `desktop:<account>` while it is open and runs the requests any process queues; a second socket waits for the lease | The relay was built in phase 2 for this; the Worker's user object held the socket itself |
| 118 | A raw connection through the desktop (a local model, a page on the home route) is one relay request: the HTTP request's bytes down, the answer's bytes back in base64 pieces, read by the HTTP reader | Keeps the relay's one-request, one-streamed-answer shape; the Worker wrote frames on the socket directly |
| 119 | A local model lookup's address is on the desktop's allow-list through an account document with an expiry (`local-probing`) | The Worker kept it in the user object's memory; the desktop may read its allow-list from another process |
| 120 | A run's model registry takes the account's local servers again when they change (`account-models:<account>`), in place | The Worker told each bot object; on Node a held bot's registry is built when it opens |
| 121 | Tailscale's single-use key and join script are copied but not called: joining at a computer's start is owed with the computers' network settings (packaging) | The Worker never called them either |
| 122 | A takeover request holds the computer with one hold that lasts 30 minutes (`acquireComputer`'s `ttlMs`), released when the owner answers or the chat is cleared | The Worker renewed a short lease on the bot's alarm; a hold's expiry already makes the computer's alarm let it go |
| 123 | A progress line's 20-second gap is kept per process (the host's memory), as the Worker kept it per object | A bot runs in one process at a time; a move between processes may send one line early |
| 124 | The Worker's `withinLimit` (with the concurrent-run, helper fan-out and stored-bytes limits), `offeredSkills` and `connectorPromptLines` are not ported | Nothing on the Worker called them; the one limit it enforces (a routine's triggers per minute) is on Node already |
| 125 | The stuck guard runs in the bot's alarm job, from any process: the holder stores `progress_at` when the model answers (at most once a minute), and the job adds the notice or queues a stop input | The Worker's object checked on its own alarm; on Node the alarm job may run where the bot is not held |
| 126 | A run starting on an idle bot first returns a conversation still on a backup model to the bot's own model (`returnToOwnModel`, the input hook), as well as when a run ends well | The end-of-work return comes after the chat replies are sent; a message sent meanwhile started on the backup (found by `settings.test.ts` under load) |
| 127 | Text the owner has typed on the control screen since the last teaching step is kept in the session's row (`typing`), and stopping records it as the last step | The Worker flushed the screen's recorder in the computer object on stop; on Node the screen and the stop route may be in different processes |
| 128 | A bot's stopped teaching recordings are deleted when any of its skill-draft cards is saved or discarded | The card carries no session id (protocol unchanged); the Worker's own save path (`saveTeachingDraft`) was never routed, so its recordings were never deleted |
| 129 | save-as-skill's `draftFromRun` is not ported | Nothing on the Worker called it |
| 130 | An approved `vault.call`'s answer reaches the bot as a note (outside data, scrubbed), and every answer a credentialed call gets marks the run outside | The Worker kept it in the object's map, which an approved call's later run never read; the connectors' approved calls already tell the bot this way |
| 131 | Credentialed calls go over the public-only transport (`callWithSecret`'s `transport`), with a development server's local origins allowed | The Worker's guarded fetch used the platform fetch; on Node every outward call pins public addresses (decision 20) |
| 132 | A coding run holds the computer for its two-hour limit (`acquireComputer`'s `ttlMs`) and lets go when it ends; the bot's alarm comes back at the limit (`rearmBot`) and stops a run past it | The Worker renewed a short lease on its alarm; one hold as long as the run may go needs no renewal, as with a takeover (decision 122) |
| 133 | A coding run's start and Stop run one command on the computer from whichever process delivers them (`onComputer`), not through the holding process's shell | An approved `coding.run` is delivered where the approval is answered, which may not hold the bot |
| 134 | Work through the runner's `wake` counts as use: a bot does not close for idleness while any runs, and a wake that finds its bot closing waits and opens it again | The idle countdown ran from the open, so work longer than the idle time lost its session (found by `runtime.test.ts` under load) |
| 135 | `SIGNUPS=closed` lets only `OWNER_EMAIL` make an account (by email code, or a GitHub or Google sign-in whose verified address it is); existing accounts still sign in; no code is mailed to an address that could not sign in. Unset is `open`, compose's default is `closed`, any other value stops the start | The handoff's template default. The owner is bootstrapped by their first sign-in, so migrate writes no account. A refused OAuth sign-in goes back to `/signin?error=signups_closed`, which the sign-in page shows without a message (UI, owner's call); a refused code request answers 403 and the page says it could not send a code |
| 136 | The computer settings use the handoff's names, `COMPUTER_PROVIDER`, `COMPUTER_SUPERVISOR_URL`, `COMPUTER_SUPERVISOR_TOKEN`; the Worker keeps `BOTS_COMPUTER_PROVIDER` until phase 8 | 14b had used `BOTS_*` names the handoff removes |
| 137 | `DESKTOP_ORIGIN` (default `app://desktop`) is a setting again, and `bots-api` answers its API calls with CORS as the Worker did | Phase 3a served tickets but dropped the CORS answer and hardcoded the origin; `desktop.test.ts` now carries the rest of the Worker's case |
| 138 | Compose keeps deployment settings; the development sign-in, model and emulator overrides (`BOTS_DEV_*`, `EMULATE_*`, `*_API_URL`, `COMPOSIO_BASE_URL`) move to `docker-compose.dev.yml` | The handoff removes those overrides outside development. Compose also forwards `GITHUB_APP_*`, `COMPOSIO_WEBHOOK_SECRET` and `VAPID_*`, which the code read but compose dropped |
| 139 | Each computer network's host interface is `kcb-` and 11 hex digits (`bridgeOf`), and `computer-firewall.sh` drops new connections from `kcb-+` to private, shared, link-local and multicast ranges, to the host (INPUT) and to ports 25, 465, 587 and 2525, in its own chain off `DOCKER-USER` | Decision 97's carry-over. Within its own network the computer reaches the supervisor as before; Docker's own chains, after `DOCKER-USER`, keep computer networks apart. the supervisor makes them without IPv6, so iptables covers them |
| 140 | The Railway template is a written project setup (`infra/bots/railway/README.md`), made into a template in Railway's dashboard in phase 6 | Railway makes templates from a project in its UI. `railway.json` stops being read on 2026-12-01, and its replacement (`.railway/railway.ts`) does not yet document a Dockerfile path, generated secrets or a bucket's variables; the setup uses only names Railway's docs give |
| 141 | A tool that puts up a card waiting for the owner (an approval, a purchase's passkey, `ask_owner`, `request_takeover`, a coding run's start) ends the turn (`END_TURN`, the harness's `terminate`): the model is not asked again, so it never words the card. `guardModelReply` no longer drops text after a card; it only lets an empty reply after one stand | The owner's call (2026-11-23): like a tool-call approval, the words are never generated rather than generated and dropped. A card that shares its round with other calls still lets the model go on with that other work. The computer's own permission card (outside text) still returns through the shell paths and is not covered |
| 142 | Answering a card wakes the bot when no process holds it (`cardsChanged` in bots-api), so its view shows the answer at once | Seen live: the runner closes an idle bot after 10 s, and an answer after that stayed "pending" in the chat until the bot's next run; the Worker's object woke on the answer |
| 143 | The computer's permission card (keep using the computer after outside text) ends the turn too: a computer tool that put it up, or found it waiting, answers with `END_TURN`, and so does `read_skill` when a skill's files met the card (its text still comes back); a block rule's refusal stays an error the run goes on from | Seen on staging (2026-11-23): the bot kept talking beside the pending card ("I'm unable to post the screenshot yet"). Closes the gap decision 141 left |
| 144 | Allowing the computer card tells the bot under `computer-allowed:<action id>` | The port passed the bare `computer-allowed` as the request id, and a bot admits a request id once, so only the first Allow ever resumed it; seen on staging. The Worker added a random suffix; the action's id is unique per answer and stays the same on a redelivery |
| 145 | Every bot has the management tools (list and create bots, groups, sidebar, a managed bot's profile, instructions, model, routines, archive), not only a Chief of Staff; `manager` now only marks a bot made from that template (its star) | The owner's call (2026-11-23), after their Main Bot told them it could not create a bot. A change from spec section 11 and the Worker. The rules around the tools stay: offered only in runs the owner started and not after outside text, a bot manages only bots it made or was assigned, and instructions and model changes always ask. The protocol's comment on `Bot.manager` still says it gets the tools; the protocol is frozen, so it is left |
| 146 | `request_secret` and a credentialed write's approval (`call_with_secret`) end the turn too (`END_TURN`); the secret card's tool result no longer says "continue with other work" | Seen on staging in phase 7 (2026-11-24): the bot talked beside the protected card. Decision 141's list missed both; the owner's rule is that every card waiting for them ends the turn |
| 147 | A bot asked by another bot (message_bot) whose run stops at a card keeps the request; the run the owner's answer starts (`after_card_submission`) answers it, as for chat apps | Found in phase 7: once cards end the turn (141, 143, 146) the stopped run has no words, and `returnResults` dropped the request, so the asking bot never heard back. Mirrors channels' `waitAfterCard` without a new column |
| 148 | bots-api refuses a request body over 100 MiB with 413 `too_large` before reading it (`REQUEST_BODY_MAX`, Hono's `bodyLimit`) | Found in phase 7: nothing in the code bounded an upload; the Worker platform refused requests over 100 MB, Node reads a body whole into memory. The same cap as before, now ours |
| 149 | web_search asks Exa's search service (`https://mcp.exa.ai/mcp`, one `tools/call` of `web_search_exa`), keyless and rate limited unless the operator sets `EXA_API_KEY`; any failure is "search unavailable", never "no results", and a bot with a computer may ask to search with its browser | DuckDuckGo's HTML page answered Railway's and Cloudflare's addresses with its bot check every time (phase 7); Exa is what the owner chose and what the reference project and opencode use by default |

### 11.1 Files and storage (as built)

- Port: `bots-ports` `ObjectStorage` (`put`, `get`, `has`, `list`,
  `delete`). Provider: `bots-adapters/src/providers/object-storage/s3`.
  Settings: `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`,
  `S3_SECRET_ACCESS_KEY`, plus `S3_PATH_STYLE` and `S3_PREFIX` (needed for
  path-style buckets and for several installs in one bucket), read by
  `objectStorageFrom` in the compositions.
- Tests use `@knightcode/bots-adapters/testing`: an in-memory store and
  `objectStorageConformance`, which runs against both the memory store and
  real S3 (`BOTS_TEST_S3_URL`; SeaweedFS in CI), so tests written against
  memory hold on S3.
- `bots-core/src/vault`: `envelope.ts` and `archive.ts` copied; `keys.ts`
  (`importKek`, `accountDataKey`) replaces `env.ts getKek` and
  `UserObject #key`.
- `bots-core/src/files`: `files.ts` (the Worker's `user/files.ts` and the
  file methods of UserObject), `attachments.ts` (`#withAttachedFiles`),
  `knowledge.ts` (the knowledge section and `read_knowledge`).
- Migration `0004_files`: `files`, `account_keys`, both with row-level
  security.
- Routes: `uploadFile`, `listFiles`, `getFile`, `deleteFile`, `pinFile`, and
  `/api/files/<id>/content` (session-checked download, same headers as the
  Worker). A message's `attachments` go through `withAttachedFiles`.
- Deletion: stored objects under `files/<account>/` and
  `computers/<account>/` go before the rows.
- Not yet: `pageExport` and the account export (pages topic, rest of
  account), `share_file`, screenshots and image outputs (computers and
  tools), MCP App panels in storage (connectors), workspace saves
  (computers). Each uses the file store when its topic lands.

Tests (10.2): `apps/bots-api/test/files.test.ts` carries
`user.test.ts` "stores files sealed and lists knowledge files per bot",
`api.test.ts` "pins and deletes a page, and pins a file" (the file half;
the page half moves with pages) and "stores and serves a file larger than an
RPC value may be", `attachments.test.ts` "gives the model the attached
files", and the object half of `deletion.test.ts`. New: knowledge files
read with `read_knowledge` through tool search, one data key under two
concurrent creations, and another account seeing none of the files.
`packages/bots-core/test/vault.test.ts` is `crypto.test.ts` with the key
from `importKek`. `bots-db/test/row-security.test.ts` now checks every
table with `account_id` has the account policy.

Browser check (compose with SeaweedFS, 2026-11-21): a text file attached in
chat shows on the message and reaches the model; a knowledge file uploaded
in a bot's settings is listed there and read by the bot; the download serves
the original bytes. The Library tab lists pages and bot outputs only, so
uploads and knowledge files are not shown there, on both stacks.

### 11.2 Vault and secrets (as built)

- Migration `0005_vault`: `vault_items`, `vault_reveals`,
  `provider_credentials`, `enrollments`, `sign_in_attempts`,
  `security_events`, all with row-level security; values sealed with the
  account's data key.
- `bots-core/src/vault`: `items.ts` (the Worker's `user/vault.ts` and the
  vault methods of UserObject, security-log lines included),
  `credentials.ts` (`accountCredentials`, a `CredentialStore` for
  `@knightcode/ai`), `enrollment.ts`, `sign-in.ts` (copied, with an
  `onChange` hook), `provider-fields.ts`, `providers.ts` (connect a key,
  complete an enrollment, fill the default model), `tools.ts` and
  `onepassword.ts` (copied unchanged).
- `bots-core/src/account/audit.ts`: the security log.
  `bots-core/src/connectors/guarded-fetch.ts`: copied (decision 12).
- `bots-adapters/src/vault/sign-ins.ts`: website sign-ins across replicas.
- Routes: `listProviders`, `connectProvider`, `disconnectProvider`,
  `beginEnrollment`, `completeEnrollment`, `beginSignIn`, `readSignIn`,
  `answerSignIn`, `cancelSignIn`, `listModels` (with the account's
  credentials), `listSecurityEvents`, `listVault`, `putVault`,
  `deleteVault`. `createBot` fills the default model from the newest
  connected provider, as the Worker's did.
- Bots now reach models through the account's own credentials (the bot
  host passes `accountCredentials` to `accountModels`).
- Not yet: the bot's vault tools (`call_with_secret`, `request_secret`
  and the secret-request card) need cards (approvals and actions); coding
  runs' sign-in hand-off (`codingCredential`) lands with coding runs; local
  model servers with the desktop link; 1Password stays off, as on the
  Worker.

Tests (10.2): `apps/bots-api/test/vault.test.ts` carries `user.test.ts`
"never returns a vault value through the API" and "refreshes a shared OAuth
credential once for two concurrent callers" (now across two processes);
`vault-depth.test.ts` "lists a login's field names...", "hands the bot's
shell its command variables..." and the `loginFields` half of "reads any
named field of a login" (the `loginField` half moves with the browser tools);
`security-log.test.ts` the vault half of "records credentials, servers and
approval changes" (servers and approvals move with their topics) and
"records a provider key being removed as well as added"; `api.test.ts` "takes
an API key from every provider", "can use a stored sign-in", "runs a website
sign-in to the end", "keeps what a provider needs beside its key", "gives a
fresh account the connected provider's default model", "gives a new bot a
connected provider's default..." and the sign-in half of "names each model's
provider and marks sign-ins". `packages/bots-core/test/vault-tools.test.ts`
is `vault-tools.test.ts` unchanged. New:
`packages/bots-adapters/test/sign-ins.test.ts` (a code pasted on another
replica finishes the login; a cancel or a new begin elsewhere stops it).

Browser check (compose, 2026-11-21): an API key saved under AI providers
shows the provider connected; a vault item added under Vault is listed
without its value (neither the API answer nor the page holds it); Activity,
Security lists both events.

### 11.3 Approvals and actions (as built)

- Migration `0006_approvals`: `actions`, `approvals`, `host_entries`,
  `provenance`, all with row-level security.
- `bots-core/src/actions`: `actions.ts` (record, claim-then-send dispatch,
  retries), `action-tools.ts` (`send_email`, `comment_on_github`, copied).
  `bots-core/src/approvals`: `approvals.ts` (digest, consume once),
  `policy.ts` and `grants.ts` (copied), `provenance.ts`, `settings.ts`
  (the owner's approval settings, logged), `gate.ts` (the Worker's
  `#gate`, `answerApproval`, `answerClientApproval`, `deliverAction`).
  `bots-core/src/threads`: `host-entries.ts` (cards) and `model-reply.ts`
  (copied).
- `bots-adapters/src/bots/actions.ts`: the gate's context for any process,
  the cards in the view, the backup delivery job, the note to the bot when
  an allowed action fails. The bot's agent now has `send_email` and
  `comment_on_github`, and the Worker's reply guards (a card's silence, an
  empty reply asked again, unreadable reasoning left out).
- Routes: `listApprovals`, `answerApproval` (with "always"),
  `getApprovalSettings`, `updateApprovalSettings`. Job:
  `action-delivery` in bots-worker.
- Not yet: question, takeover and secret-request cards and their answers
  (`ask_owner`, `request_takeover`, the vault tools), suggestions, the
  inbox items an approval adds, passkey-confirmed purchases (payments), the
  computer's `computer.use` approval (computers), `vault.call` writes, and
  the shortening of old messages (memory). The owner's message is recorded
  as the request Auto-Review checks against.

Tests (10.2): `packages/bots-adapters/test/actions.test.ts` carries
`actions.test.ts` case by case, two answers and two deliveries now from two
processes' pools, plus `review-fixes.test.ts` "3: overlapping deliveries
of a reconcilable action send it once" and "5: an approved action that
failed to send is delivered again" (by a second process instead of the
alarm). `apps/bots-api/test/approvals.test.ts`: the card in the chat
answered from another process and sent once, the Block and Allow lists
(`review-3-fixes.test.ts`), deny and "always", the note when an allowed
action cannot be done. `apps/bots-worker/test/jobs.test.ts`: the backup
delivery job sends a failed action again and removes itself.

Browser check (compose, 2026-11-21): a bot's `send_email` shows the
approval card (Allow, Always allow, Not now) in the chat; Allow settles the
action (as failed: no mail provider in compose yet) and the bot is told.

### 11.4 Connectors (as built)

- Migration `0007_connectors`: `integration_accounts`, `plugin_catalog`
  (global), `global_docs` (system only).
- bots-core `connectors/`: `catalog.ts`, `permissions.ts`, `mcp.ts`,
  `mcp-apps.ts`, `mcp-tools.ts` (copied), `mcp-servers.ts` (documents in
  Postgres; OAuth state spent under the document's row lock),
  `plugin-index.ts` (D1 to Postgres), `app-tools.ts` (Composio's tools over
  the port), `bot-apps.ts` (apps section, `use_app`), `account.ts` (the
  user object's connector methods), `guarded-fetch.ts` (takes a transport).
  `skills/files.ts` and `skills/github-import.ts`: the pure parts the plugin
  index reads with.
- bots-ports `integrations.ts`; bots-adapters
  `providers/integration/composio`, `network/public-fetch.ts`,
  `connectors/settings.ts`, `bots/connectors.ts` (app tools, the
  `<app>.<tool>` and `bot.use_app` adapters).
- Routes: the catalog, connect, disconnect, update, add, test, check and
  remove; `setBotApps`; `getPanelUrl`, `appAction`; `/api/mcp/callback`;
  the sandbox origin's `/panel/<token>`. Jobs: `plugin-index` (crontab),
  `connector-revoke`. Account deletion revokes Composio's events and
  connections first and removes `panels/<account>/`.

Tests (10.2): `packages/bots-core/test/connectors.test.ts` (the pure cases of
the Worker's `connectors.test.ts` and `plugin-parts.test.ts`, plus the
transport hop), `apps-section.test.ts`;
`packages/bots-adapters/test/public-fetch.test.ts` (DNS rebinding);
`apps/bots-api/test/connectors.test.ts`: the account cases of
`connectors.test.ts`, `mcp-servers.test.ts` (token, header, test,
permissions, the bot's server tools), `mcp-app-panels.test.ts` (panel card,
signed link, sandbox-only, a panel's call waits for the owner),
`composio-tools.test.ts` (tools behind tool search, a write asks in Never
ask and is sent once when answered on another process, blocked tools and
removed access rechecked, the newest connection used), deletion revokes;
`apps/bots-worker/test/jobs.test.ts`: the daily plugin index. Not yet
ported: the OAuth server sign-in case of `mcp-servers.test.ts` (it fakes
the global fetch for a made-up host, which the Node transport resolves for
real; it needs an OAuth emulator on loopback) and the Auto-Review case
(carry-over). `packages/bots-adapters/test/composio-auth.test.ts`: copied.

Browser check (compose, 2026-11-21): the Connect apps catalog from Node
(`40`); the add-server dialog (`41`; the web app accepts https addresses
only, so the http emulator was added through the route); the server
connected with 5 tools (`43`); a bot given the app found
`weather_show_weather` with tool search, called it and answered, and its
panel card was stored; the panel's link served the emulator's HTML from
the sandbox origin under the panel policy (`45`), while the app framed it
only as "cannot be shown here" (http, decision 26).

### 11.5 Channels (as built)

- Migration `0008_channels`: `channel_links`, `link_codes`, `slack_teams`,
  `bot_addresses`, `mail_correspondents`, `mail_sends`, `mail_health`,
  `channel_replies`, all with row-level security; webhooks route in the
  system scope.
- bots-core `channels/`: `contract.ts`, `format.ts` and `chart-svg.ts`
  (copied), `linking.ts`, `slack-events.ts` (the signature check and the
  event parsing), `settings.ts` (the user object's channel methods),
  `inbound.ts` (the hooks' routing and `receiveMail`), `replies.ts` (the
  chats waiting on an answer). bots-core `mail/`: `addresses.ts`, `mail.ts`
  (reading mail, the cap and bounces, sending, the inbound signature).
  bots-ports `mail.ts`.
- bots-adapters: `providers/messaging/telegram`, `providers/messaging/slack`
  (sender, names, install), `providers/email/cloudflare`,
  `channels/settings.ts` (from the environment), `channels/charts.ts`,
  `bots/channels.ts` (a chat's message into the bot, the answer back when
  its work ends, the notice when a card waits, `send_email`'s adapter). The
  runner takes `onAdmitted`; `BotInput` has `afterCard`.
- Routes: `getChannels`, `createTelegramCode`, `createSlackChannelCode`,
  `slackInstall`, `linkSlackDms`, `updateChannelLink`, `deleteChannelLink`,
  `claimBotAddress`; `/hooks/telegram`, `/hooks/slack` (DMs and channel
  posts; its routine triggers come with routines), `/hooks/email`,
  `/auth/slack/callback`; `/auth/email` sends codes through the mail port.
- `infra/bots/email-ingress`: the forwarding Worker (decision 33).

Tests (10.2): `apps/bots-api/test/channels.test.ts` carries
`channels.test.ts` case by case through two processes: the Telegram link,
reply and `reply_parameters`; moving a chat; the group in Mentions only,
Listen and room rules, the owner speaking by their own chat; charts as
pictures and as data; the webhook secret; Slack DMs; the Slack channel code
(refused from an account that did not install) and Listen; In-Reply-To and
References on a reply from the bot's address; the 50-a-day cap (now 51
concurrent sends), replies to correspondents, the pause after bounces;
reserved, brand and taken addresses, the old one kept after a rename; mail
as outside text and review 3.2's forged owner address. "Tells a Telegram
chat where to answer" and "the answer that follows a card" run on an
approval card here (the question card is carry-over).
`packages/bots-core/test/channel-format.test.ts` is `channel-format.test.ts`
unchanged; `mail.test.ts` has the mail-reading case and the address rules.
`approvals.test.ts` "tells the bot when an allowed action cannot be done"
now gives its bot an address, so its mail still fails for having no
provider.

Browser check (compose, the Telegram emulator, a catcher for the mail API,
2026-11-21): a new bot gets its address from its name and Settings, Chat
apps lists it (`50`); Get code for Courier (`51`); the code sent to the
webhook links the chat, and Settings shows "Telegram · Direct messages, To
Courier" (`52`); a Telegram message reaches the thread and the answer goes
back as a reply to it (`53`); a signed mail to Courier's address appears in
its thread as outside text (`54`), and the answer goes from
`courier.<handle>@…` with "Re:" and the threading headers. Not checked live:
Slack (no workspace) and real sending (decision 28).

### 11.6 Routines (as built, first part)

- Migration `0009_routines`: `routines`, `routine_runs`, `routine_retries`,
  `run_inputs`, `routine_triggers`, `source_control_installations`, all
  with row-level security; routing reads in the system scope.
- bots-core `routines/`: `schedule.ts` (copied), `store.ts` (the store and
  the bot's earliest deadline), `triggers.ts` (events, outside text,
  routing and indexing), `webhook.ts`, `email-trigger.ts`, `fire.ts`
  (matching, held bot posts, a firing's input and request id, runs in
  Activity), `tool.ts` (`my_routines`). The bot's extension takes `tools`.
- bots-adapters `bots/routines.ts`: `fireRoutine`, `dispatchEvent`,
  `routineEvent`, `fireDue`, `routineInputAdmitted`, `runGrant`,
  `routineOutcome` (retries after 1 and 5 minutes, paused after three),
  `storeWake` and `rearmBot` (decision 37). The runner has `held`; the host
  gives the bot `my_routines`, arms the alarm and settles a routine's
  outcome when the bot's work ends.
- Routes: `listRoutines`, `getRoutine`, `createRoutine`, `updateRoutine`
  (409 on a stale copy), `deleteRoutine`, `testRoutine`, `mintWebhook`,
  `estimateWatch`, `listRuns` and `stopRun` for routine runs; `createBot`
  adds a template's routines, paused. Hooks: `/hooks/w/<id>/<secret>`;
  `/hooks/email` fires email routines (decision 41). Job: `bot-alarm` fires
  due routines and retries.

Tests (10.2): `apps/bots-api/test/routines.test.ts` carries
`routines.test.ts` (the grant against an email's instructions, SPF/DKIM,
an address from the name and an older one, missed firings coalesced (now
by three alarms at once, decision 42) with the alarm job armed from the
database, one webhook URL per routine,
a run's end recorded, runs of overlapping events all ended),
`my-routines.test.ts` (the bot's own routines, the owner's left alone, and
a run that read outside text refused; the stale save, now as the route's
409), `routine-retries.test.ts` (1 minute, 5 minutes, paused; the inbox
half is carry-over) and `watch-estimate.test.ts` through the route.
`packages/bots-core/test/schedule.test.ts`: the cron and daylight-saving
cases; `packages/bots-adapters/test/alarm.test.ts`: `scheduler.test.ts`.
The GitHub and Slack cases of `routines.test.ts` move with the event
sources.

### 11.6b Routine event sources (as built)

- bots-core `routines/`: `slack-trigger.ts` (Slack events for routines,
  named by the account's lookup), `github.ts` (the signed delivery, event
  names, installations), `app-events.ts` (Composio's Standard Webhooks
  delivery, its notices, readable payloads); all three join the matchers.
  bots-core `connectors/account.ts`: `appEvents`, `appEventTitle`,
  `syncAppTriggers`, `appSignInExpired` (decisions 43, 44).
- bots-adapters: `providers/source-control/github` (`appJwt`,
  `commentAsApp`), `routines/settings.ts` (`eventSettingsFrom`), the
  `github.comment` adapter (decision 45). Job: `app-triggers`.
- Routes and hooks: `listAppEvents`; `/hooks/slack` also fires Slack
  routines; `/hooks/github`; `/hooks/composio`.

Tests (10.2): `apps/bots-api/test/events.test.ts` carries the GitHub and
Slack cases of `routines.test.ts` (signed PR event, unsigned refused, the
installation's account only, the app's own comment, keyword messages,
Slack's resend, the app's own posts, other bots' posts held for "include")
and `app-triggers.test.ts` (the event list, one registration per event,
following a routine's triggers, disconnect and reconnect, a failed
registration retried by the job, a signed V3 event and nothing else, an
expired sign-in; the inbox half of the notices is carry-over).
`packages/bots-core/test/`: `slack-trigger.test.ts`, `github-events.test.ts`,
`app-events.test.ts` (the pure cases, copied).

Browser check (compose, 2026-11-21): a webhook routine made in the routine
editor, its URL minted there, fired by a POST (a wrong secret refused); the
run in the thread with the body as outside text and in Activity (`60`-`64`);
a one-off reminder fired by the worker's bot-alarm job 84 ms after its time,
once, and turned off (`65`; the first try recorded four runs, decision 42);
a Slack mention routine made in the editor and fired by a signed event
(`70`-`72`). Not checked live: GitHub and Composio (no app or key on the dev
stack; covered by the emulators in the tests).

### 11.7 Memory (as built)

- Migration `0010_memory`: `notes` (with `search`), `notes_state`,
  `note_vectors`, `open_work`, `memory_dream_state`, `history_search`,
  `history_search_state`, all with row-level security; shared memory is the
  account document `shared-memory`.
- bots-core `memory/`: `notes.ts`, `open-work.ts`, `history.ts` (search and
  read, redacted), `dream.ts`, `memory.ts` (`recallNotes`), `tools.ts`
  (save_note, forget_note, open_work); `recall.ts`, `search.ts`,
  `extract.ts`, `shared.ts`, `index-file.ts`, `import.ts`, `redact.ts`,
  `context-rules.ts` copied. The bot's extension takes `memory` (the shared
  and memory sections) and shortens old messages in its request hook.
- bots-adapters `bots/memory.ts`: the memory tools and sections, recall
  before the owner's message, learning after a run (decisions 49, 50).
- Routes: `listNotes`, `getNote`, `deleteNote`, `approveNote`,
  `shareNotes`, `getSharedMemory`, `listOpenWork`, `addOpenWork`,
  `updateOpenWork`, `deleteOpenWork`.

Tests (10.2): `packages/bots-adapters/test/memory.test.ts` carries
`memory.test.ts` case by case, `recall-evals.test.ts` (100, 1,000 and
10,000 messages), `memory-review.test.ts`'s first case and
`review-fixes.test.ts` 9 and 19, with a durable harness on memory storage
as the bot's conversation; `packages/bots-core/test/memory-rules.test.ts`:
redaction (`model-reply.test.ts`, its redaction half) and review 15;
`apps/bots-api/test/memory.test.ts`: recall reaching the model across
processes, review 14 (learning after a run), `shared-memory.test.ts`, the
second case of `memory-review.test.ts`, and the routes. The fake model
server's memory helper calls answer from a queue of their own (`memory`),
so the extraction after each run never takes a reply a test scripted for
its chat (the first full run failed five tests that way).

Browser check (compose, 2026-11-21): a fact told in chat was saved after
the run and shows in the bot's memory pane (`82`); an open-work item added
there reached the prompt; a question about it recalled the note into the
model's request (`83`).

### 11.7b Skills (as built)

- Migration `0011_skills`: `skills` and `skill_files` (`bytea`), with
  row-level security; account deletion removes both.
- bots-core `skills/`: `library.ts` (`SkillLibrary`: add, list by scope,
  bot and words, update, share, delete, a skill's files), `tools.ts`
  (read_skill, list_abilities, save_skill, delete_skill and the skills
  section); `files.ts`, `github-import.ts` and the drafts copied.
  `AccountConnectors` adds an app's written skills when the owner asks for
  them, and a plugin's commands, skills (with their files) and agents
  (helper presets) on connect; disconnecting removes them (decision 54).
- The bot's host gives the skill tools the bot's apps (from the catalog)
  and the account's helper presets.
- Routes: `listSkills`, `createSkill`, `updateSkill`, `deleteSkill`,
  `shareSkill`, `readSkillFile`, `putSkillFile`, `deleteSkillFile`,
  `previewGitHubSkills`, `addGitHubSkills`, `listHelperPresets`.

Tests (10.2): `packages/bots-core/test/skills.test.ts` carries
`skill-files.test.ts`'s pure cases (paths, GitHub import, a plugin skill's
files); `apps/bots-api/test/skills.test.ts` its storing and serving
cases, `skill-tools.test.ts`, `skills.test.ts` (bot-saved until shared,
another bot's skill not readable) and `plugin-parts.test.ts`'s connect
case, with the marketplace served through the connectors' transport.

Browser check (compose, 2026-11-22): a skill made in the library with a
file (`references/tone.md`) lists with "1 file" (`84`); its line reached
Echo's prompt, and Echo, a bot from phase 3a, loaded `read_skill` with
tool search and read the file (`86`, after decision 55).

### 11.8 Pages (as built)

- Migration `0012_pages`: `pages`, `page_versions`, `shared_pages`, with
  row-level security (decision 56); account deletion removes them.
- bots-core `pages/`: `pages.ts` (the block checks, the description given
  to the model, `PageStore` with versions, pins and share links,
  `pageMarkdown`, `sharedPage`), `widgets.ts` (copied, with
  `refreshRoutineWidgets`), `tools.ts` (save_page writes the page and its
  card in one transaction; read_page).
- The bot's host gives the page tools; a saved page shows its card and
  sends the `page` account event; a routine's run refreshes the widgets
  that read it (decision 57).
- Routes: `listPages`, `getPage`, `updatePage`, `deletePage`, `pinPage`,
  `listPageVersions`, `getPageVersion`, `restorePageVersion`,
  `pressPageButton` (decision 58), `getPageShare`, `setPageShare`,
  `exportPage` (Markdown into the file store, both formats, as on the
  Worker); `/p/:token` serves a shared page sandboxed, as the Worker did.

Tests (10.2): `packages/bots-core/test/pages.test.ts` carries the first
and third cases of `pages.test.ts` (the model-call counter went with the
model factory it counted; `widgets.ts` imports no model);
`apps/bots-api/test/pages.test.ts` its second and last cases, the page half
of `api.test.ts` "pins and deletes a page, and pins a file", and
save_page's card, read_page and the export.

Browser check (compose, 2026-11-22): Echo's save_page showed the page live
in its card in the chat, its script reading `page.data` (`87`, `88`); the
Pages library and the bot's Library tab list it (`89`); its share link
opened in a new tab without a session (`90`).

### 11.8b Inbox and pushes (as built)

- Migration `0013_inbox`: `inbox_items`, `inbox_tasks`,
  `suggestions_made`, `suggestions_dismissed`, `push_subscriptions`,
  `held_pushes`, with row-level security (decision 59); account deletion
  removes them.
- bots-core `inbox/`: `inbox.ts` (items, tasks, `botWaits`),
  `suggestions.ts`, `presence.ts` (held pushes, presence, previews),
  `tools.ts` (suggest_work); `catch-up.ts` copied and `web-push.ts` copied
  with Node's byte types. A bot's needs-you also reads its open items
  (decision 60); a note waiting for the owner adds its item itself
  (decision 62).
- bots-adapters `bots/inbox.ts`: items added or cleared send `bot-status`
  with needs-you; `notifyOwner` holds a push and flushes it once the owner
  is away; `ownerPresence`; `flushPushes` (the worker's `push-flush` job).
  Wired in: an approval card's item and push (actions), a paused routine's
  item and push (routines), the run's finish push (host), Composio's two
  notices (`/hooks/composio`), presence from the UI socket (decision 61).
- Routes: `listInbox`, `updateInboxItem`, `createTask`, `updateTask`,
  `getCatchUp`, `getPushKey`, `subscribePush`, `unsubscribePush`,
  `answerSuggestion` (decision 63); answering an approval clears its item.

Tests (10.2): `packages/bots-core/test/inbox.test.ts` carries the catch-up
case of `inbox.test.ts` and the preview rules of `push.test.ts`;
`apps/bots-api/test/inbox.test.ts` the other cases of `inbox.test.ts`, the
first three of `push.test.ts` (plus a gone subscription and the push
routes), a waiting note's item, tasks and the catch-up route;
`routines.test.ts` and `events.test.ts` now also check the paused routine's
and Composio's inbox items.

Browser check (compose, 2026-11-22): with Echo asking, its email's card
showed in the chat, the Inbox listed it under Waiting and Echo's sidebar
row showed needs-you (`92`, `93`); Not now in the chat moved the item to
Done and cleared needs-you (`94`). A suggestion card's Do it closed its
item and started Echo on it, with the note to the bot hidden from the chat
(`95`, `96`). Pushes are not checked in the browser (no push service
reaches a local stack); the tests decrypt them.

### 11.10 Groups and bot messages (as built)

- Migration `0014_groups`: `bot_groups`, `group_messages`, `group_turns`,
  `bot_messages_seen`, `bot_requests`, with row-level security; account
  deletion removes them.
- bots-core `groups/`: `turns.ts` (the turns, addressing and handoffs,
  over `Database`), `groups.ts` (the store and the thread view),
  `message-bot.ts` (copied; its hop is read asynchronously).
- bots-adapters `bots/groups.ts` (`runGroup` under its lease, `groupTurn`,
  `groupView`, `groupChanged`) and `bots/messages.ts` (`sendBotMessage`,
  `receiveBotMessage`, `returnResults`, the rows and sidebar line). The host
  gives the bot message_bot; a run another bot started neither pings the
  owner nor replaces the sidebar line; the owner's message starts a new
  chain (`ownerSpoke`).
- Routes: `createGroup`, `getGroup`, `updateGroup`, `deleteGroup`,
  `getGroupHistory`, `getExchange`; `listBots` lists the groups. The UI
  socket serves group frames (decision 65).

Tests (10.2): `packages/bots-core/test/groups.test.ts` carries
`group-handoff.test.ts` and the addressing half of `team.test.ts`'s group
case; `apps/bots-api/test/groups.test.ts` `team.test.ts`'s first four cases
and "only what came after", a group chat run over the socket (a handoff, a
pass, another account refused, deletion), and a request's result going
back.

Browser check (compose, 2026-11-22): a group of Echo (lead) and Scholar;
the owner's question was answered by Echo, whose handoff showed as a line
and gave Scholar the next turn; the sidebar row shows the group with the
latest message (`97`).

### 11.11 Helpers and the fleet tools (as built)

- No migration: `bots` already had `managed_by` and `sort_order`.
- bots-core `groups/`: `fleet.ts` and `helpers.ts`, copied (only imports
  changed); `bots/bots.ts`: `createBot` takes the managing bot,
  `checkManaged`, `managerUpdate`, `managedBotIds`, `setManagedBots`,
  `instructionVersions`.
- bots-adapters `bots/fleet.ts`: `fleetDeps` (the tools' work, each change
  announced as an account event), `fleetAdapter` (the two approved changes,
  through `adapterFor`), `offerFleet` (the holder's `beforeSubmit`),
  `offeredToolNames`. The host gives every bot start_helper (deferred, its
  presets from the connectors) and a manager the management tools.
- Routes: `createBot` makes a Chief of Staff a manager;
  `listInstructionVersions`, `listManagedBots`, `setManagedBots`.

Tests (11.11): `packages/bots-core/test/fleet.test.ts` carries
`team.test.ts`'s paging case, the helper half of its offering case and its
profile-pointer case, and `plugin-parts.test.ts`'s helper preset case;
`apps/bots-api/test/fleet.test.ts` `helpers-card.test.ts`, `team.test.ts`'s
offering, instructions and announcing cases (the model change added),
`work-tools.test.ts`'s archive case (the owner's assignment added) and
`push.test.ts`'s fourth case. The push decryption moved to
`test/support/push-subscriber.ts`, shared with `inbox.test.ts`.

### 11.12 Billing and payments (as built)

- Migration `0015_billing`: `balances`, `reservations`, `credit_grants`,
  `billing_journal`, `usage`, `spend_limits`, `purchases`, `bank_links`,
  `passkeys`, with row-level security; account deletion removes them.
- bots-core `billing/`: `balance.ts` (reserve, settle, grant, revoke, the
  limit, the journal), `plans.ts` and `webhooks.ts` (copied), `usage.ts`,
  `billing.ts` (the plan from Stripe's events, `reserveFor`, the billing
  view, auto top-up, receipts, country). bots-core `payments/`: `link.ts`
  (the provider interface), `spend.ts` (limits, purchases, the wallet, the
  passkey challenge), `finance.ts` (bank links: link, renew, list, unlink,
  revoke), `tools.ts` (buy, bank_accounts).
- Providers: `payment-wallet/stripe` (billing, the Link wallet, test mode),
  `finance/plaid`, `passkey/webauthn`.
- bots-adapters `bots/payments.ts`: `verifySpend`, `purchaseAdapter`,
  `armBankRenewal`, `revokeBilling`; the host gives buy and bank_accounts
  where offered and records each run's usage; a routine firing checks the
  plan.
- Routes: `getBilling`, `subscribe`, `cancelSubscription`, `topUp`,
  `setSpendingLimit`, `setAutoTopUp`, `listUsage`, `getPayments`,
  `linkWallet`, `setSpendLimits`, `getFinance`, `linkBank`,
  `completeBankLink`, `unlinkBank`; `answerApproval` takes the passkey;
  `/hooks/stripe`. The worker runs `bank-renewal`; the development deletion
  revokes bank links and Stripe customers.

Tests (11.12): `packages/bots-core/test/billing.test.ts` (the formulas,
event parsing, plan rules, usage and the challenge of `billing.test.ts` and
`payments.test.ts`); `packages/bots-adapters/test/stripe.test.ts`
(`billing.test.ts`'s last two cases); `apps/bots-api/test/billing.test.ts`
(`billing.test.ts`'s first seven, with a real run's usage on the usage
page); `apps/bots-api/test/payments.test.ts` (`payments.test.ts` but the
card-number case, with a real passkey from `test/support/passkey.ts` where
the Worker stubbed the verifier, a replay and another site's assertion
refused, and deletion removing a bank link); `apps/bots-worker/test/
jobs.test.ts` the bank-renewal job.

### 11.13 Coding runs (as built)

- Migration `0016_coding`: `coding_runs`, with row-level security; account
  deletion removes it.
- bots-core `runs/`: `run-script.ts` and `run-token.ts` (copied),
  `coding-runs.ts` (the store, `parseRepo`, the pull request's marker,
  Activity's rows), `coding.ts` (the coding model, the signed-in providers,
  the run's sign-in hand-off), `coding-tool.ts` (start_coding_task, offered
  with computers). `routines/github.ts`'s delivery carries `codingPull`.
- The `source-control/github` provider gains the coding runs' calls
  (installation, a repository's token, its default branch, the pull request,
  installation details, the app's page).
- bots-adapters `bots/coding.ts`: `runModel`, `codingProblem`,
  `codingRunLive`, `codingStatus` (opening the pull request), `stopCodingRun`,
  `codingPullRequestClosed`; a run's end tells the bot as outside text.
- Routes: `getCodingSettings`, `setCodingModel`, `stopCodingRun`; `listRuns`
  and `stopRun` include coding tasks; `/api/coding/credential`,
  `/api/coding/status`; `/hooks/github` closes coding cards.

Tests (11.13): `packages/bots-core/test/runs.test.ts` carries
`coding.test.ts`'s first two cases; `apps/bots-api/test/coding.test.ts` its
last two (the security log and Stop added) and Settings > Coding's routes.
`fleet.test.ts`'s offering case now waits for the owner's answer before the
email, as the Worker's did (its wait for an idle status could pass before
the run began).

### 11.14 Computers, 14a: the computer and E2B (as built)

- Migration `0017_computers`: `computer_meta`, `computer_holds`,
  `computer_screens`, `computer_saves`, `computer_snapshots`, with
  row-level security.
- bots-core `computers/`: `identity.ts`, `maintenance.ts`, `abuse.ts`,
  `browser-tools.ts`, `screens.ts` (copied), `provider.ts` (the interface,
  `keepsMemory` and `resume` in place of the Worker's `instanceof`),
  `save-coordinator.ts` and `computer-state.ts` (over Postgres),
  `workspace.ts` (sealed saves under `computers/<account>/`).
- bots-adapters: `computers/bridged.ts`, the `computer/e2b` provider,
  `bots/computers.ts` (holds, start, sleep, blocks, the alarm, saves, the
  browser, logins, the desktop, the client's state, control),
  `bots/computer-providers.ts`, `bots/bot-computer.ts` (the bot's hold, its
  remote env, its tools and the `computer.use` guard and adapter); the host
  gives a bot with computer access its shell, files, browser and desktop;
  the spending limit route tells the computers; the worker runs
  `computer-alarm`.
- Routes: `getComputer`, `setControl`, `getSetupScript`, `putSetupScript`,
  `protectedInput`.

Tests (11.14): `apps/bots-api/test/computers.test.ts` carries
`computer.test.ts`'s lifecycle, isolation, budget, review 3.16 and 3.17,
keep-alive, the bot-run two-hour case and its four `computer.use` cases (the
fake model now scripts calls side by side). Checked in the browser on the
owner's E2B account: a bot's bash ran on the sandbox as its own OS user, and
`show_screen` posted the sandbox's desktop into the chat.

### 11.15 Computers, 14b: Docker computers (as built)

- `infra/bots/src/supervisor/`: `engine.ts` (the Engine API calls),
  `supervisor.ts` (start, check, remove, the bridge proxy), `main.ts` (the
  entry, `infra/bots/dist/supervisor.js` in the image). Compose's
  `supervisor` service under the `docker-computers` profile; the computer
  image is built locally as `knightcode-computer:local`.
- bots-adapters: the `computer/docker` provider (over the supervisor, from
  the bridged base); `COMPUTER_PROVIDER=docker` with
  `COMPUTER_SUPERVISOR_URL` and `COMPUTER_SUPERVISOR_TOKEN`.

Tests (11.15): `infra/bots/test/supervisor.test.ts` drives the provider
through the supervisor against a fake engine and a fake bridge (the
container's settings, one start, running and gone, no snapshots, the proxy
and WebSocket with the bridge's token and not the supervisor's, refusals);
`infra/bots/test/computer-image.test.ts` carries `computer.test.ts`'s Chrome
flags and guard case. Checked in the browser on the compose stack with the
real image: a bot's bash ran in its container as its own OS user and could
not reach the supervisor, `show_screen` posted the container's desktop, and
a file the bot wrote came back after an idle sleep (saved, container
removed) and a wake on a fresh container. The live container had its limits,
dropped capabilities and a network holding only it and the supervisor.

### 11.16 Computers, 14c: screens, takeover and maintenance (as built)

- bots-core `computers/`: `screen-page.ts` and `screen-assets.ts` (copied);
  the provider's `vnc` and `screenModule` in place of `screen`.
- bots-adapters: `bots/computer-screens.ts` (issue, check, the viewer page,
  its modules, the screen socket's session); in `bots/computers.ts`
  `startMaintenance`, the job run by the alarm, `revokeScreens` and the
  screens' fanout signal; the bridged base's `vnc` and `screenModule`.
- bots-api: `getScreen` and `runMaintenance`; the screen's page and modules
  are raw routes in `app.ts`, its socket is served with the others.

Tests (11.16): `apps/bots-api/test/computer-screens.test.ts` carries
`computer.test.ts`'s screen URL, filter, viewer page, lost machine, failed
start, unfunded, revoked and module cases, its maintenance cases (review
3.19, the watchdog, a job's step, a rerun after its save, Update) and its
screen hold cases (out of and back in view, the owner in control, Stop, the
two-hour cases), plus a sleeping computer's Update, the route, a view that
passes input once the owner takes control, and one screen opened through the
server (route, page, socket handshake, a revoked socket refused). Checked in
the browser on the owner's E2B account: the Computer tab woke the paused
sandbox and showed its desktop live, the owner took control and typed into
the bot's Chrome, Update saved, replaced the sandbox and put the workspace
back, and Stop saved, paused the sandbox and closed the screen.

### 11.17 Phase 3b close-out checklist (2026-11-22)

Found by checking the protocol's routes against `HANDLERS`, the Worker's
tool names and source files against the Node source, and the Worker's test
files against this plan. Each line is crossed out in the commit that does it.

- ~~Bot tools: `set_status`, `update_bot` (with the address rename),
  `web_fetch`, `web_search`, `help`; the abilities and today sections; the
  owner's tool switches and `listBotTools`~~ (bot-tools commit).
- ~~Bot tools: `run_on_my_computer`~~ (desktop commit).
- ~~Bot tools: `#sendProgress` (with `set_status`), `ask_owner` (question
  card, its chat notice and a typed reply), `request_takeover` (its
  computer hold), deleting one-task secrets when the work ends~~ (cards
  commit; bots-api `cards.test.ts`, and cases in `channels.test.ts`,
  `computers.test.ts` and `threads.test.ts`).
- ~~Bot tools: `generate_image`, `share_file`~~ (outputs commit; bots-core
  `output-tools.test.ts`, bots-api `bot-tools.test.ts`; share_file's read
  on a real computer is left to the image's tests, the fake computer has
  no file protocol).
- ~~Run pieces: the repeat guard~~ (bot-tools commit).
- ~~Run pieces: failure text (`failureDetail`), the backup model a failed
  run falls back to (`#fallBack`)~~ (settings commit).
- ~~Run pieces: the stuck guard's notice and stop~~ (stuck commit; bots-api
  `stuck-run.test.ts`). The account limits (`withinLimit`) and connector
  skills in the prompt (`offeredSkills`, `connectorPromptLines`) are not
  ported: the Worker never called them (decision 124).
- ~~`exportAccount`, `duplicateBot`, `restoreInstructions`, `exportBot`,
  `importRecipe` (recipes)~~ (recipes commit).
- ~~Account routes: passkeys (`beginPasskey`, `addPasskey`, `deletePasskey`,
  and passkey sign-in at `/auth/passkey`), `deleteAccount`, `search`~~
  (account commit; bots-api `account.test.ts`).
- ~~Bot and thread routes: `clearConversation`, `react`, `reactInGroup`,
  `undoSettingsChange` (with update_bot's settings-change card),
  `saveSkillDraft`, `discardSkillDraft`, `answerSecretRequest`,
  `linkPreview`, and `/api/favicon`~~ (threads commit; bots-api
  `threads.test.ts`).
- ~~Bot routes: `startTeaching`, `stopTeaching`, `discardTeaching`, with the
  control screen's recording~~ (teaching commit; bots-api
  `computer-screens.test.ts`).
- ~~Settings routes: backup models, home routing (stored), Tailscale,
  1Password (not available, as on the Worker)~~ (settings commit; bots-api
  `settings.test.ts`).
- ~~Settings routes: local models and home routing's desktop view~~
  (desktop commit).
- ~~Desktop: the desktop link (its socket holding the relay), the desktop
  sign-in's code exchange, the HTTP tunnel, local models, home routing's
  page loads through the desktop~~ (desktop commit; bots-api
  `desktop.test.ts`, bots-core `desktop.test.ts`).
- ~~Computers 14d and the carry-over in 11.9~~ (carry-over commits). What
  11.9 still lists is phase 5's (the computers' firewall rule) or phase 6's
  (deploying `email-ingress`), or stays as on the Worker.
- ~~Worker tests no section names yet~~ (all carried by the test-carry
  commits). `cloudflare-computer` has no Node meaning (the Containers
  provider is gone, decision 99); the mechanisms that replaced it are
  tested: a live computer whose bridge does not answer is an error, not a
  loss (infra/bots `supervisor.test.ts`), and a container runs until the
  computer's own idle sleep, not a platform's inactivity timeout (bots-api
  `computers.test.ts`'s ten-idle-minutes case). Carried: `e2b-computer` (bots-adapters,
  case by case; its rebuild-meanwhile case comes from another process's
  provider over the same stored handle), `stale-refs` (infra/bots, beside
  `computer-image.test.ts`, until phase 8 moves the image's code there),
  `charts` (bots-core for the spec, SVG and abilities line; bots-adapters
  for the PNG, a reply's pictures and Slack's upload against a local Web
  API; bots-api `channels.test.ts` for the email reply's attachment, and
  bots-adapters `cloudflare-mail.test.ts` for how the REST API is sent it), `save-coordinator`
  (bots-adapters, on Postgres, with a case for two processes taking leases
  at once), `maintenance` (bots-core),
  `group-preview` (bots-api `groups.test.ts`, its quiet group a case of its
  own), `socket-close` (bots-api `sockets.test.ts`: a dropped socket's 1006
  on Node's `ws`), `running-activity` and `reply-context` (bots-core
  `reply-context.test.ts`), `screen-keyboard` (bots-core), `worker` (its
  health and 404 cases are `health.test.ts`'s, its key case bots-core
  `vault.test.ts`'s), `show-tools` (bots-api `bot-tools.test.ts`), `today`,
  `repeat-guard` and `web-fetch` (bots-core `bot-tools.test.ts`), `recipes`
  (bots-core and bots-api `recipes.test.ts`, with `api.test.ts`'s duplicate
  case and export, import and restore through their routes), `review-fixes` (7 and 10 in bots-api `sign-in.test.ts`, 11 in bots-core
  `live-view.test.ts`, 16 in `safe-next.test.ts`; the others where their topics carried them), `link-preview`
  and `clear-chat` (bots-api `threads.test.ts`), `cards` (bots-api
  `cards.test.ts`), `takeover-hold` (bots-api `computers.test.ts`),
  `backup-models` (bots-api `settings.test.ts`), `desktop-link` (its
  command, revoked-session and Tailscale cases; its enrollment case is
  `vault.test.ts`'s), `local-models` and `http-tunnel` (bots-api and
  bots-core `desktop.test.ts`).

### 11.18 Phase 5: packaging (as built)

- Compose: Postgres, the bucket (SeaweedFS, decision 1), migrate, api, worker,
  and the supervisor under `docker-computers`; deployment settings only, the
  development overrides in `docker-compose.dev.yml` (decision 138).
- `infra/bots/install.sh`: writes `.env` once from `.env.example` with random
  secrets, the origin and the owner (sign-ups closed, decision 135), then
  builds and starts; `--docker-computers` builds the computer image, starts
  the supervisor and runs `computer-firewall.sh` (decision 139).
- `infra/bots/railway/README.md`: the personal template's project (decision
  140). `infra/bots/README.md`: install, sign-in, the TLS proxy, Docker
  computers, backup and restore.

Checked (11.18): the install script against a stub `docker` (refuses a first
run without an origin, writes every secret at its length, keeps `.env` on a
rerun, the compose and supervisor calls), its `.env` through `docker compose
config`; the firewall in Docker Desktop's Linux VM (nft backend) from a
`kcb-` network: the internet and its own network reached, the LAN, the host,
another network, port 587 and 169.254.169.254 refused; backup and restore of
the development database into a fresh Postgres after `migrate` (no errors,
the rows back, the runtime login under row security). Shell scripts pass
shellcheck 0.10.

### 11.9 Carry-over (owed by a later topic)

- ~~Connectors: the OAuth sign-in case of `mcp-servers.test.ts` with a loopback OAuth
  emulator, and the Auto-Review case of `composio-tools.test.ts`~~ (connectors
  carry-over commit; bots-api `connectors.test.ts`, the Auto-Review case also
  checking that the reviewer's ASK asks the owner).
- Approvals and actions: ~~the bot's vault tools (`vaultTools`) and the
  secret-request card (with its inbox item); `secret-request.test.ts` and
  the write path of `call_with_secret`~~ (vault commit; bots-api
  `secret-request.test.ts`). ~~Also question and takeover cards
  (with their inbox items, needs-you and push notice)~~ (cards commit), and
  ~~grants from routines (decision 19)~~ (routines commit, decision 38;
  bots-api `routines.test.ts`'s grant case).
- ~~Packaging (phase 5): a host firewall rule for the computers' networks
  (decision 97) in the install script~~ (packaging commit, 11.18). Computers 14d: ~~teaching's recording
  of the owner's input on a control screen (the Worker's `InputRecorder`
  steps)~~ (teaching commit), ~~`share_file` and image
  outputs into the file store~~ (outputs commit), ~~the `loginField` half of
  `vault-depth.test.ts`~~ (bots-core `vault-tools.test.ts`), ~~coding runs' start and stop~~ (coding commit), ~~fill_card~~
  (adcdbef6e), ~~files in a bot message, skill files on the computer~~ (files commit),
  ~~teaching~~ (teaching commit).
- ~~Coding runs (computers, decision 84): `#startCoding` (the hold, the
  run token and the detached script, with `KC_GIT_EMAIL` from the bot's
  address), `#killCoding` on Stop, `#checkCoding` (the hold renewed, the
  two-hour limit), releasing the hold when a run ends, and offering
  start_coding_task (its `coding.run` adapter)~~ (coding commit; bots-api
  `coding.test.ts`'s two-hour case; the script's start on a real computer
  is checked live, the fake computer has no command protocol).
- Payments: auto top-up is stored and shown, and Composio overage is never
  reserved, both as on the Worker.
- Routines: the watch trigger stays unbuilt, as on the Worker.
- Inbox: ~~clearing a chat's
  cards' items~~ (threads commit), ~~and the stuck guard's notice~~ (stuck commit) (rest of bots); ~~a computer
  approval asked again expiring the stale one's item~~ (14a commit; bots-api
  `computers.test.ts`'s retired-card case checks the item since the Slack
  names commit). The
  desktop badge count (`badgeCount`) is not built: the Worker never called
  it.
- ~~Groups and bot messages: files sent with a bot message, to and from the
  computer (computers, decision 68)~~ (files commit; bots-api `groups.test.ts`).
- Skills: drafting a skill from a chat answer (save-as-skill's
  `draftFromRun`) is not ported: the Worker never called it (decision 129);
  ~~teaching on the computer~~ (teaching commit) and ~~a
  skill's files copied to the bot's computer (computers)~~ (files commit; bots-api `skills.test.ts`); ~~recipes' skills~~
  (recipes commit; bots-api `recipes.test.ts`).
- Memory: a memory model and embedding setting is not built: bots-protocol
  has no route for either, and only the Worker's tests set its embedder
  (`setEmbedderFactory`), so recall stays keyword-only, as on the Worker. ~~Recipes' memory~~ (recipes
  commit; bots-api `recipes.test.ts`); importing notes (`importNotes`) has
  no route yet, as on the Worker.
- Channels: ~~the question card's chat notice ("Reply here, or answer") and a
  typed reply answering it (with `ask_owner`); the progress lines to a
  waiting chat (`#sendProgress`, with `set_status`) and their two tests~~
  (cards commit); ~~email routines and Slack's routine triggers on the hooks, with
  `slackUserName`~~ (routine event sources commit; bots-api `routines.test.ts`
  and `events.test.ts`, which checks the channel's and person's names since
  the Slack names commit); ~~a bot renamed by itself (update_bot) or by
  its manager (edit_bot_profile) claiming its new name's address~~ (bot-tools
  commit for update_bot, connectors carry-over commit for edit_bot_profile;
  bots-api `fleet.test.ts`);
  deploying `email-ingress` and the catch-all (phase 6, owner).

## Required tests

- `storage/postgres` passes every case of durable's storage conformance suite.
- One runner per bot under two processes; a killed step resumes; an
  interrupted send is not repeated (9.4).
- Row-level security: a query in one account's transaction returns no row of
  another account, for every table in section 5 with `account_id`.
- The fanout: a change committed in one process reaches a socket held by
  another, and a dropped socket resuming with `since` gets every frame it
  missed and none twice.
- Every moved test passes; none is deleted or weakened; the Workers suite
  stays at its baseline beside them until phase 8.

## Exclusions

Do not add in this work:

- Any feature from the post-migration services spec.
- Changes to `packages/bots-ui`, `apps/bots/web` (except its API proxy target)
  or the desktop app's Bots mode.
- Changes to `packages/bots-protocol` routes, entities or frames.
- Data export or import between the Cloudflare and Node stacks.
- pgvector, a second search engine, or a vector database (note vectors stay
  JSON, as today).
- A connections service of our own (connections stay on Composio).
- Model ids in code.

## Validation

```sh
# Inventory still complete (from the repo root):
rg -c "^\s*route\(" packages/bots-protocol/src/api.ts           # 181
rg -l "SqlStorage|ctx\.storage" apps/bots/src | wc -l            # 37 today; unchanged until phase 8
# After phase 1, on the Node packages only:
rg "@cloudflare/|cloudflare:" packages/bots-core packages/bots-ports packages/bots-adapters packages/bots-db apps/bots-api apps/bots-worker   # no matches
rg "process\.env" packages/bots-core packages/bots-ports packages/bots-adapters packages/bots-db   # no matches
node scripts/checks/bots-import-boundaries.test.mjs
bun run check-types
```

## Stop condition

Phase 0 is complete when:

- the baseline (section 1) is recorded with counts and flakes;
- every object and D1 table (section 5), every route (section 8), every alarm
  (section 4.3) and every place that relies on Durable Object behaviour
  (section 4) has its file, line and replacement;
- the owner has answered section 7.1-7.4 (done 2026-11-20).
