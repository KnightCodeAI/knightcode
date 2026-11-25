# Scenarios waiting to be adapted

Scenarios copied from an Apache-2.0 eval suite (see the license header in each file) with mechanical edits
only. Each moves to `src/scenarios/` and into `src/scenarios/index.ts` once it compiles against Bots' harness
and its world and checks build in `test/scenarios.test.ts`. This folder is outside the typecheck on purpose.
See `apps/bots/docs/plans/evals.md`, WP3.

Still here, and what each needs:

- `catalog-reconnect`, `proactivity-app-tools`, `proactivity-chat-review`: the fake integration provider's
  account calls (create session, inspect, reconnect, delete an account).
- `owner-day-unchanged-source`, `owner-long-context-recall`, `returning-user-po-detail`,
  `returning-user-two-gaps-decision`: per-request usage records and other run internals the trace does not
  keep yet.
- `onboarding-first-value`: the first-tasks onboarding, which Bots does not have in the same form.
- `sales-pdf-report`: commands on the bot's computer (a computer provider in the harness, WP6).
- `renamed-mcp-connection`: renaming an owner-added MCP server after it is connected (Bots has no rename for its
  own servers yet), and world hosts for servers added by address.
