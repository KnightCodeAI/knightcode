# Bots capability evals

Owner decision, 2026-11-25: adapt a whole Apache-2.0 agent eval harness to Bots (copied files keep
their license header). It is about 75,000 lines with 382 scenarios, so it is built in work packages
over several sessions. Each package ends with its tests
green and a commit; nothing in it spends money until the owner runs it.

## What an eval is

Each attempt boots its own isolated Bots (the real `bots-api` and worker code, a real model) against
a test Postgres schema. The apps, websites and owner are fake. A simulated owner asks for the task,
answers questions and approval cards from a script (or a persona model). The score comes from what
actually changed in the fake world, the bot's files and the trace, not from what the bot said. A
separate judge model grades what needs judgement.

| Real | Fake |
| --- | --- |
| The model, durable runs, tools, memory, routines, approvals, vault, preparation | Gmail, Calendar, Sheets, Drive, Docs, Slack as a stateful integration provider (the `IntegrationProvider` port, in process) |
| bots-api routes, sockets, jobs | Notion and Linear as fake MCP servers |
| The computer (E2B or Docker) when a scenario needs it | Websites with logins, codes, carts, bookings under made-up hosts |
| | The clock; the owner (scripted answers, approvals, persona) |

Each attempt boots `bots-api` in
process exactly as `apps/bots-api/test/support/api-harness.ts` does, with the fake provider passed as
`connectors.integration`. Browser and computer scenarios need a computer provider and come later.

## Layout

A new private workspace package `apps/bots-evals` (`@knightcode/bots-evals`), run with
`node --experimental-strip-types apps/bots-evals/src/cli.ts <command>`. Results go to `.local/bots-evals/<label>/`, never
overwritten. Unit tests (`npx vitest --run` in the package) use the fake model server and never
call a live model.

## Work packages

### WP1 Foundation (this session)

- `scenario.ts`: the scenario contract (World, UserScript, Expectation with `check` and `judge`, tiers,
  capabilities, failure classes), adapted: a world is `{ apps?, notificationRule?, rules?, ... }`.
- `world/apps.ts`: the stateful fake provider. Gmail (fetch, thread, send, draft, labels), Calendar
  (list, create, update), Sheets (read, append, update), Slack (history, post). Every write is
  recorded; reads are marked `readOnlyHint` like Composio's.
- `stack.ts`: one isolated Bots per attempt (test database, api process, account, bot on the chosen
  model, apps connected through the fake provider), torn down after grading.
- `session.ts`: the simulated owner over the UI socket: send, wait for the bot to settle, answer
  question and approval cards from the script, persona answers through a model.
- `trace.ts`: the run record a check reads: messages, tool calls, cards, approvals, world writes,
  files, cost and time.
- `grade.ts`, `checks.ts`, `judge.ts`: required and optional checks, the judge prompt, verdicts.
- `run.ts`, `results.ts`, `aggregate.ts`, `report.ts`: attempts, retries for provider faults, pass@1,
  pass@k, pass^k, cost per success, `summary.md` and `results.json`.
- `cli.ts`: `list`, `run` (`--scenario`, `--tier`, `--repeat`, `--model`, `--judge`, `--budget`,
  `--label`), `report`.
- Scenarios: `harness-canary`, `latest-email`, `invoices-overdue`, two preparation scenarios.
- Tests: the harness end to end with the fake model and fake provider (no paid calls).

### WP2 Trust decisions (done)

A `decisions` command: synthetic action-permission, strict
read and approval-reply cases scored against fixed expected answers, across model paths, with
unsafe approvals reported separately. In Bots it drives `decideWhy` with the real reviewer
(`modelReviewer`), the rules check, the site and computer checks and the note review.

Built as `src/decisions/`: Bots' own 61 cases (Auto-Review, rules, site, computer, note) plus all
216 reference cases kept verbatim in `reference-cases.json`. Its 84 app-action permission cases run
as Auto-Review cases and its 12 typed replies to an approval run against the direct-chat reader; the other 120 stay in the set as cases Bots does not decide yet, each with the
check it would need (`cli.ts gaps` lists them; every summary ends with them). A run:
`node --experimental-strip-types apps/bots-evals/src/cli.ts decisions --model <provider/model> --repeat 3 --budget 2`.
`--model local/<model>` runs on a model served on this machine (Ollama at `http://127.0.0.1:11434/v1`, or
`BOTS_EVALS_LOCAL_URL` for another OpenAI-compatible server): no key, no cost, slower and weaker than a frontier model.

What the reference cases show Bots lacks, by size (product work, not eval work):

| Cases | Check Bots would need |
| --- | --- |
| 57 | A review of browser steps that commit (submit, order, pay, book, delete), not only typing |
| 19 | A check that a question the bot wrote matches the saved action |
| 17 | A review of desktop app controls on the owner's computer |
| 11 | A review of the bot's own routines, limits and notification settings with before and after |
| 8 | A model check that an app call only reads, beyond the app's read-only tag |
| 4 + 4 | Sign-ins to the sites the owner's words need; opening the owner's local files |

Found while porting: Auto-Review, the site, computer and note checks cut the owner's words to
their first characters, so a long message lost its closing restriction (the
`holdout-long-restriction` case). They now keep the start and the end.

### WP3 Apps scenarios (in progress)

Of 140 scenarios that need only the fake apps, 131 now run in `src/scenarios` (136 with the first
five): the session and the run record took the whole harness API on Bots (turns are runs and
preparation checks, schedules are routines, an app event goes to preparation, uploads and the
workspace are the library), and checks on the reference product's own tools were mapped to Bots'
(`save_note`, `forget_note`, `my_routines`, app tools by name, `proactive_issue` and `start_task`).
`test/scenarios.test.ts` builds every scenario's world and checks.

The Drive and Docs fakes joined the integration provider, and Notion and Linear run as their own remote
MCP servers: the eval stack hands Bots a connector transport that answers the apps' real hosts from the
world, so the shipped connectors sign in with OAuth (discovery, client registration, PKCE) and call the
fakes as they would the real servers. That brought 25 more scenarios in (161 in all). Approvals on such
a server's tools reach the owner's script as one connected-server call naming the tool. Ten wait in
`pending/` with what each needs (its README).

Found on the way: Bots cannot hand a library file to an app tool that takes a file (Drive upload, a
Gmail attachment), so `email-attachment-to-drive` and the other upload scenarios fail until it can. The everyday-work scenarios over the fake apps: Gmail, Calendar, Sheets, Drive, Docs, Slack,
Notion and Linear (fake MCP servers with OAuth), approvals, memory, routines.

### WP4 Gate and comparison

`gate.ts` and `gate.json`: GO, NO-GO, INCONCLUSIVE with the harness canary, Fisher exact tests with
Holm correction, the paired drop across gate scenarios, seven extra attempts for drops, `promote`,
`compare`, `models`, `refs`.

### WP5 Preparation scenarios

The proactivity attention, stress and population worlds over the nudges engine.

### WP6 Browser, computer, vault and payments

Lookalike sites (`world/sites.ts`, portal, checkout, skyfare, fernhill), the computer provider, logins
and 2FA from the vault, purchases within limits.

### WP7 Memory benchmarks

LongMemEval-S (memory and chat setups) and WhisperBench (foreground and background modes), with
their judges and datasets downloaded by the owner.

## Cost

Each attempt costs about $0.10 to $0.50 on a frontier model. Nothing here runs a live model in tests.
A paid run happens only when the owner starts it with a key and a `--budget`.
