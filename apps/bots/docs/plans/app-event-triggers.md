# App-event triggers: connected apps start routines

Status: specified 2026-11-17, not started
Date: 2026-11-17

**Goal:** A routine can start on an event from an app connected through
Composio, for example "a new email arrives in my Gmail". The owner picks the
app and the event in the routine editor; KnightCode registers the trigger with
Composio, receives Composio's signed webhook, and fires every routine listening
for that event on that account, with the event as outside text. Removing the
routine, the trigger or the app removes the registration.

**Architecture:** The routing table already in D1 (`routine_triggers`) becomes
the single source of truth for which app events an account needs. Its
`composio` route key gains the event slug. The account's `UserObject`
reconciles that set against Composio's list of active trigger instances
(create what is missing, delete what is no longer wanted), on every routine
index change and from its alarm when Composio is down. The webhook adapter
parses Composio's V3 payload and routes by connected account plus event slug.
No new D1 table, no migration.

## 0. Mandatory reading

- `apps/bots/docs/design.md` section 12 (trigger sources, "Gmail and other
  connected apps that offer events through Composio") and section 13
  (outside text, standing grants).
- `apps/bots/src/routines/triggers.ts` (whole file): `TriggerEvent`,
  `TriggerAdapter`, `asOutsideText`, `routesFor`, `dispatchEvent`.
- `apps/bots/src/routines/composio-events.ts` (whole file): the adapter this
  package rewrites.
- `apps/bots/src/routines/routines.ts:259-291`: `routeKeys` (line 269 builds
  the composio key) and `indexRoutine`.
- `apps/bots/src/worker.ts:341-347`: `/hooks/composio`, owner lookup in
  `composio_accounts`.
- `apps/bots/src/bot/bot-object.ts:1090-1115` (`#index`, create, update,
  delete), `:1138-1145` (`routineEvent`, adapter `matches`), and every other
  place that changes a routine: `:1364` (pause after failures), `:2296`
  (client update with `ifUpdatedAt`), `:2847-2882` (`my_routines` create,
  cancel, change), `:3267` (client create). Two of them delete
  `routine_triggers` rows with inline SQL (`:1113`, `:2861`).
- `apps/bots/src/user/user-object.ts:400-411` (`alarm`, the `revoke-pending`
  retry this package copies), `:1292-1296` (`appEvents`, today a stub with a
  `ponytail:` note), `:1306-1320` (connect writes `composio_accounts`; the
  Composio `user_id` is `this.#accountId`), `:1487-1515` (`#revokeLeftovers`,
  `disconnectApp`).
- `apps/bots/src/connectors/composio.ts`: `ComposioClient` (`#call`,
  `connect`, `connectionStatus`, `tools`, `execute`).
- `apps/bots/src/account/deletion.ts:60-70`: Composio cleanup on account
  deletion (connections revoked one by one; a failure stops the deletion).
- `packages/bots-ui/src/routines/TriggerPicker.tsx:287-321`
  (`AppEventFields`), `packages/bots-protocol/src/entities.ts:313` (the
  `composio` trigger schema), `packages/bots-protocol/src/api.ts:574`
  (`listAppEvents`), `packages/bots-protocol/src/fake/index.ts:846`.
- `apps/bots/test/routines.test.ts:65-86`: the GitHub trigger test, the model
  for the new tests. `apps/bots/test/emulators/composio.ts`: the emulator,
  which has no trigger endpoints yet.
- Composio docs, "Subscribing to events":
  https://docs.composio.dev/docs/setting-up-triggers/subscribing-to-events
  (V3 payload, signature).

## 1. Problem

The feature is advertised (comparison.md section 3 lists "app events such as
new Gmail" as a KnightCode lead) and the UI offers an "App event" trigger, but
nothing works end to end. Three separate defects, each enough on its own:

**1a. No events to choose.** The routine editor fills its Event select from
`listAppEvents`, which is:

```ts
// apps/bots/src/user/user-object.ts:1292
async appEvents(appId: string): Promise<{ id: string; name: string; description: string }[]> {
	const entry = (await this.catalog()).find((candidate) => candidate.id === appId);
	// ponytail: an app's trigger events come from Composio's trigger catalog, not wired yet; none are listed.
	return entry ? [] : [];
}
```

**1b. Nothing is registered with Composio.** Composio sends an event only for
a trigger instance created on a connected account. No code creates one:
`rg -n "trigger_instances" apps/bots/src` has no match. Checked live on
2026-11-17: the project had zero active trigger instances while the owner's
Gmail was connected.

**1c. The parser reads fields Composio never sends.**

```ts
// apps/bots/src/routines/composio-events.ts:6,22-25
type ComposioEvent = { type?: string; data?: { toolkit?: string; trigger_slug?: string; connected_account_id?: string; payload?: unknown } };
...
const account = body.data?.connected_account_id;
const app = body.data?.toolkit?.toLowerCase();
const event = body.data?.trigger_slug;
if (!account || !app || !event) return [];
```

Composio's V3 payload (the version a new subscription gets) is:

```json
{
  "id": "msg_...",
  "type": "composio.trigger.message",
  "metadata": {
    "log_id": "...",
    "trigger_slug": "GMAIL_NEW_GMAIL_MESSAGE",
    "trigger_id": "ti_...",
    "connected_account_id": "ca_...",
    "auth_config_id": "ac_...",
    "user_id": "<KnightCode account id>"
  },
  "data": { "...": "the trigger's own payload" },
  "timestamp": "..."
}
```

There is no toolkit field anywhere. Every genuine event therefore returns
`[]`: the hook answers 200 and nothing fires. Observed live: two deliveries
for a hand-made Gmail trigger were accepted (200) and dropped.

Two smaller defects the same change must fix:

- Routine deletion removes routing rows with inline SQL in two places
  (`bot-object.ts:1113`, `:2861`), so any hook on "routing changed" would miss
  them.
- `composio.trigger.disabled` and `composio.connected_account.expired` events
  (the dev subscription sends both) are ignored, so a trigger Composio turned
  off fails silently.

## Decisions (fixed)

| Question | Decision | Rejected, and why |
|---|---|---|
| Where the wanted set lives | `routine_triggers` rows with `kind = 'composio'`; route key `<accountId>:<appId>:<EVENT_SLUG>` | A new `composio_triggers` table (a second copy of routing state that can drift); storing trigger ids in the UserObject (Composio's own list is authoritative and filterable) |
| Who registers | `UserObject.syncAppTriggers()` (one per account; it already owns Composio and `composio_accounts`) | Each BotObject registering its own (two bots on one event would create and delete each other's instance) |
| How | Reconcile: wanted = distinct composio route keys for the account in D1; current = `GET /trigger_instances/active?user_ids=<accountId>`; create missing, delete unwanted | Create on save and delete on remove (misses rows deleted by other paths, never heals after an outage) |
| When | After every `#index`/`#unindex` in the BotObject (fire and forget, errors logged), after `connectApp` completes and after `disconnectApp`; on failure set `app-triggers-pending` and retry from the alarm every 10 minutes | A cron sweep of every account (work for accounts with no app triggers) |
| Paused routines | Their rows stay, so their instance stays; `routineEvent` already ignores inactive routines | Removing instances on pause (a paused Gmail routine would miss nothing it should catch, but resuming would need a re-register round trip; not worth the code) |
| Which events are offered | Only trigger types whose `config.required` is empty; created with `trigger_config: {}` | A config form per trigger type (GitHub's need owner/repo; GitHub has native triggers already). Checked 2026-11-17: Gmail 2/2, Slack 9/9, Google Calendar 6/6, Notion 8/8 need no config; GitHub 43/46 do |
| Event list source | `GET /triggers_types?toolkit_slugs=<app>&limit=100`, every page, cached in the UserObject for 24 hours per app; also keep only items whose slug starts with the app's upper-case toolkit prefix or whose `toolkit.slug` equals the app | Trusting the filter alone (the auth-config endpoint ignores its filter, see commit `024d2e530`) |
| Matching | By route key (account, app, slug); `matches` compares the slug only | Matching on a toolkit field (V3 has none) |
| Payload versions | V3 only; anything else is answered 200 with no event and logged once | Parsing V1/V2 too (the subscription is created as V3; legacy shapes would be dead code) |
| `composio.connected_account.expired` | Set that app's connection to `reconnect` and add an inbox item "Reconnect <App> to keep its events coming" | Ignoring it (routines silently stop) |
| `composio.trigger.disabled` | Inbox item naming the app and event; the next sync re-creates the instance only if it is still wanted | Re-creating at once (a trigger Composio disabled for errors would flap) |
| Composio `user_id` | The KnightCode account id, as `connect` already passes; required because the project has 2FA on | A separate mapping |

## 2. Contract

### Composio client (`apps/bots/src/connectors/composio.ts`)

```ts
export interface ComposioTriggerType { slug: string; name: string; description: string; requiresConfig: boolean }
export interface ComposioTriggerInstance { id: string; slug: string; connectedAccountId: string; disabled: boolean }

/** Event types a toolkit offers (all pages), filtered to that toolkit. */
triggerTypes(toolkit: string): Promise<ComposioTriggerType[]>;
/** Active trigger instances owned by `userId` (`GET /trigger_instances/active?user_ids=`, all pages). */
triggerInstances(userId: string): Promise<ComposioTriggerInstance[]>;
/** `POST /trigger_instances/<slug>/upsert` with { connected_account_id, user_id, trigger_config: {} }; returns the id. */
upsertTrigger(slug: string, input: { connectedAccountId: string; userId: string }): Promise<string>;
/** `DELETE /trigger_instances/manage/<id>`; true when Composio no longer has it (200, 404 or 410). */
deleteTrigger(id: string): Promise<boolean>;
```

Response fields seen live on 2026-11-17: active instances carry `id`,
`trigger_name` (the slug), `connected_account_id`, `user_id`, `disabled_at`;
upsert answers `{ "trigger_id": "ti_...", "type": "webhook" | "poll" }`;
an unknown id on delete answers 410.

### Route keys (`apps/bots/src/routines/routines.ts`)

```ts
else if (trigger.kind === "composio" && trigger.event)
	keys.push({ kind: "composio", key: `${accountId}:${trigger.appId.toLowerCase()}:${trigger.event.toUpperCase()}` });
```

A composio trigger with no event chosen yields no key (it cannot fire).

### Adapter (`apps/bots/src/routines/composio-events.ts`)

```ts
type ComposioV3 = {
	type?: string;
	metadata?: { trigger_slug?: string; connected_account_id?: string; trigger_id?: string };
	data?: unknown;
};
```

`verify` keeps today's signature check unchanged (Standard Webhooks: base64
HMAC-SHA256 of `id.timestamp.body`, 5-minute window), then:

- `type === "composio.trigger.message"` with a slug and a connected account:
  one `TriggerEvent` with `routeKey: <connected account id>` (the worker
  rewrites it, below), `title: "<App name>: <event name or slug>"`,
  `text: asOutsideText(<app id>, JSON.stringify(data, null, 2))`,
  `fields: { event: <SLUG> }`.
- `composio.connected_account.expired` and `composio.trigger.disabled`:
  return `[]` from `verify`, and hand the parsed body to a second export
  `composioNotice(env, body)` the worker calls, which forwards to the owning
  `UserObject` (`appTriggerNotice`).
- Anything else: `[]`.

`matches(trigger, event)`: `trigger.event.toUpperCase() === event.fields.event`.

### Worker (`apps/bots/src/worker.ts:341-347`)

The owner lookup stays; the route key becomes
`${owner.account_id}:${owner.app_id.toLowerCase()}:${event.fields.event}`.

### UserObject (`apps/bots/src/user/user-object.ts`)

```ts
/** Event types for a connected Composio app (24 h cache); [] for other sources. */
appEvents(appId: string): Promise<{ id: string; name: string; description: string }[]>;
/** Makes Composio's active instances for this account match the composio routing rows; false if anything failed. */
syncAppTriggers(): Promise<boolean>;
/** A trigger-disabled or account-expired notice from the webhook. */
appTriggerNotice(notice: { kind: "disabled" | "expired"; slug?: string; connectedAccountId: string }): Promise<void>;
```

`syncAppTriggers`:

1. wanted = `SELECT DISTINCT route_key FROM routine_triggers WHERE kind = 'composio' AND account_id = ?`,
   parsed into `{ appId, slug }`; skip keys without a slug.
2. accounts = latest `connected_account_id` per `app_id` from
   `composio_accounts` (the same `MAX(rowid)` query `catalog()` uses), kept
   only where the app's connection status is `connected`.
3. current = `triggerInstances(accountId)`.
4. For each wanted `{ appId, slug }` with a connected account and no current
   instance of that slug on that account: `upsertTrigger`.
5. For each current instance whose `(app of its connected account, slug)` is
   not wanted, or whose connected account is not the app's latest: delete it.
6. Any failure: `writeDoc("app-triggers-pending", true)` and arm the alarm 10
   minutes out; success clears it. `alarm()` retries like `revoke-pending`.

### BotObject (`apps/bots/src/bot/bot-object.ts`)

- New `#unindex(routineId)` holding the `DELETE FROM routine_triggers`
  statement; `:1113` and `:2861` call it.
- `#index` and `#unindex` end with `void this.#user().syncAppTriggers().catch(...)`
  only when the routine had or has a composio trigger (no Composio calls for
  schedule-only routines).

### UI and protocol

No protocol change: `listAppEvents` already returns `{ id, name, description }`;
`id` is the slug. `AppEventFields` needs one change: show the event's
description under the select, and "This app has no events KnightCode can use
yet." when the list is empty. The fake backend's `APP_EVENTS` keeps working.

## 3. Implementation phases and files

1. Client + emulator: `composio.ts` (four methods), `test/emulators/composio.ts`
   (`GET /api/v3/triggers_types`, `GET /api/v3/trigger_instances/active`,
   `POST /api/v3/trigger_instances/:slug/upsert`,
   `DELETE /api/v3/trigger_instances/manage/:id`, plus
   `POST /api/v3/__fail_triggers {count}` like `__fail_deletes`).
2. Route keys + `#unindex`: `routines.ts`, `bot-object.ts`.
3. Reconcile: `user-object.ts` (`appEvents`, `syncAppTriggers`, alarm,
   `appTriggerNotice`), hook calls in `bot-object.ts`, `connectApp` completion
   and `disconnectApp` in `user-object.ts`.
4. Webhook: `composio-events.ts`, `worker.ts`.
5. UI copy: `TriggerPicker.tsx`.
6. Account deletion: `deletion.ts` deletes the account's instances
   (`triggerInstances` + `deleteTrigger`) before revoking connections.

## 4. Required tests

New file `apps/bots/test/app-triggers.test.ts`, using the Composio emulator
and `fakeModels` as `routines.test.ts` does.

- `appEvents("gmail")` lists the emulator's Gmail types, drops types with
  required config and types of another toolkit the emulator returns for an
  unfiltered query.
- Creating a routine with a composio trigger registers exactly one instance
  for that slug on the app's latest connected account with `user_id` = the
  account id; a second routine (same or another bot) on the same event
  registers nothing new; deleting one keeps it; deleting both removes it.
- Each mutation path reconciles: client update, `my_routines` create, change
  and cancel, routine delete.
- Changing a trigger's event swaps the instance; removing the trigger removes
  it; a routine with an app chosen but no event registers nothing.
- Disconnecting the app removes its instances; reconnecting (a new connected
  account) moves them to the new account.
- Composio failing (`__fail_triggers`) leaves `app-triggers-pending` set and an
  alarm armed; the alarm's retry converges and clears it.
- A signed V3 `composio.trigger.message` for that slug fires the routine once
  (`{ fired: 1 }`), with the payload in the run as outside text; an unsigned
  or stale-timestamp one is 401; the same slug on another account's connected
  account does not fire it; another slug does not fire it; a paused routine
  does not fire.
- A V3 body with the old fields (`data.toolkit`, `data.trigger_slug`) fires
  nothing (guards against regressing to the old parser).
- `composio.connected_account.expired` sets the app to `reconnect` and adds
  one inbox item; `composio.trigger.disabled` adds one inbox item.
- Account deletion deletes the account's instances.
- Existing suites stay green: `routines.test.ts`, `connectors.test.ts`,
  `composio-auth.test.ts`, `composio-tools.test.ts`, `deletion.test.ts`,
  `my-routines.test.ts`.

## 5. Exclusions

Do not add:

- Config forms for trigger types with required fields (GitHub's), or any
  per-trigger `trigger_config` in the routine schema.
- V1/V2 payload parsing.
- A D1 table or migration for trigger instances.
- Polling-interval settings (Composio's default stands).
- App events for non-Composio sources (curated and custom MCP servers have no
  event channel).
- Any change to the signature check beyond moving it.

## 6. Validation

```bash
cd apps/bots
bunx vitest --run test/app-triggers.test.ts test/routines.test.ts test/connectors.test.ts test/composio-auth.test.ts test/composio-tools.test.ts test/deletion.test.ts test/my-routines.test.ts
npx tsc --noEmit -p tsconfig.check.json   # packages/ai and env errors are pre-existing noise
rg -n "ponytail: an app's trigger events" src          # expect: no match
rg -n "data\?\.toolkit|data\?\.trigger_slug" src       # expect: no match
rg -n "DELETE FROM routine_triggers" src/bot           # expect: one match, inside #unindex
rg -n "trigger_instances" src/connectors/composio.ts   # expect: matches for active, upsert, manage
```

Live check on bots-dev (Claude in Chrome, the owner's Gmail is connected as
`ca_1WZ22MpE8tgt`; the dev webhook subscription `ws_LYgEvrkw_pzR` is V3 and its
secret is `COMPOSIO_WEBHOOK_SECRET` in `.dev.vars`):

1. Delete the hand-made instance `ti_wklmWG1niX8B` first (`DELETE
   /api/v3/trigger_instances/manage/ti_wklmWG1niX8B`), so the Worker's own
   registration is what gets tested.
2. On a test bot, new routine, Add trigger > App event > Gmail > "New Gmail
   Message", prompt "Post the subject of the new email here.", save.
   `GET /trigger_instances/active?user_ids=<account>` shows one
   `GMAIL_NEW_GMAIL_MESSAGE` on `ca_1WZ22MpE8tgt`.
3. Send the owner a mail from the owner's own Gmail. Within a few minutes the
   routine runs once; the run's input is fenced outside text with the subject.
   `bun kc-bots-reference/test-run-2026-11-17/spans.ts composio` shows the
   delivery with status 200.
4. Delete the routine; the instance is gone from Composio's active list.

## Stop condition

App-event triggers are complete when:

- every test in section 4 passes and the suites listed there are green;
- the `rg` checks in section 6 match as stated;
- the live check in section 6 passed on bots-dev, steps 1-4, seen in the
  owner's browser;
- comparison.md's section 3 claim ("app events such as new Gmail") is true
  without qualification.
