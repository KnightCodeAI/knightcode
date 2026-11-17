# 1Password: logins from the owner's 1Password

Status: specified 2026-11-17, **blocked on the owner** (a route decision, and
for the preferred route a request to 1Password); not started
Date: 2026-11-17

**Goal:** When a bot needs to sign in to a website, the owner approves on
their own device and the login comes from their 1Password, so the owner does
not copy passwords into the KnightCode vault. Until a route is chosen and
built, Settings > Vault > 1Password says plainly that it is not available and
offers no button that cannot work (done in the same change as this spec).

**Architecture (once a route is chosen):** `OnePasswordProvider`
(`src/vault/onepassword.ts`) stays the seam. The browser tool's login fill
asks the provider for a login by origin; the provider asks the owner and
either fills the page itself (agentic autofill) or returns the values for one
fill and forgets them (SDK routes). Nothing from 1Password is written to the
vault, D1 or logs.

## 0. Mandatory reading

- `apps/bots/docs/design.md` section 21 (Vault, 1Password and passkeys) and
  section 23, Launch dependencies ("1Password's integration route for
  third-party agent platforms").
- `apps/bots/src/vault/onepassword.ts` (whole file): `OnePasswordProvider`,
  `FakeOnePassword`, `UnsetOnePassword`, `onePasswordFor`.
- `apps/bots/src/api/settings.ts` (`getOnePassword`, `connectOnePassword`,
  `disconnectOnePassword`), `apps/bots/src/env.ts`
  (`ONEPASSWORD_AGENT_SIGNIN`).
- `packages/bots-ui/src/settings/OnePassword.tsx` (`onePasswordRow`),
  `packages/bots-protocol/src/entities.ts` (`OnePasswordSchema.available`).
- `apps/bots/test/vault-tools.test.ts:79` (the fake in use).
- `apps/desktop/src/main/bots/` (the desktop app's link to the cloud, for the
  desktop route).

## 1. What 1Password offers (checked 2026-11-17)

| Route | What it is | Public, no agreement? | Runs in a Worker? | Fits section 21? |
|---|---|---|---|---|
| **Agentic Autofill** ("1Password for Agents") | The owner approves each sign-in in the 1Password app; 1Password fills the agent's browser over an end-to-end encrypted channel. The agent never receives the password. | **No.** The developer page (https://www.1password.dev/agentic-autofill) lists only a partner integration (Browserbase). There is no public API or SDK for a third-party platform and no application form; it points to the developer community and Slack. Business accounts also need an admin policy ("Allow AI Agents to autofill for users"). | n/a (1Password does the fill) | **Yes**, exactly the design's promise |
| **SDK + desktop-app sign-in** (`DesktopAuth`, JS SDK 0.4.0+) | The SDK asks the local 1Password app; the owner approves a prompt. | Yes (SDK docs, governed by the 1Password API Terms of Service). | No: must run beside the owner's 1Password app, so in KnightCode's desktop app. | **Partly.** One approval gives "temporary access to the entirety of the authorized 1Password account" until 10 minutes of inactivity (https://www.1password.dev/sdks/concepts.md), not one login. The values pass from the desktop app to the bot's cloud computer to be typed in. |
| **Service account + SDK** | A token scoped to vaults the owner picks; no person signs in. | Yes. Rate limits per token are 1,000 reads per hour on personal and family plans. | **Not officially.** The JS SDK ships a Node WebAssembly build loaded from disk; issue https://github.com/1Password/onepassword-sdk-js/issues/184 (Workers and edge runtimes) is open with no maintainer reply. | **No.** KnightCode would hold a standing token and read passwords itself. Service accounts cannot read the Personal or Private vault, so the owner must move logins to a new vault. |
| **Connect** | A self-hosted REST server (Docker). | Yes. | No: the owner would run and expose a server. | No (same as a service account, plus hosting). |

## Decisions

| Question | Decision | Rejected, and why |
|---|---|---|
| Which route to build first | **Agentic Autofill**, once 1Password grants access | Desktop-app SDK (whole-account access per approval and values on the cloud computer: a weaker promise than section 21 makes; build only if the owner accepts that, see below); service account (standing token in KnightCode, no Worker support, no Personal vault) |
| What ships before that | The honest screen: "Not available yet", the reason, and the vault's website logins as the alternative; no Connect button (`available: false` from `getOnePassword`) | A Connect button answering 503 (a dead button) |
| `ONEPASSWORD_AGENT_SIGNIN` | Stays; turning it on still throws until a provider exists | Removing it (the switch is where the real provider goes) |

## 2. Owner actions (all needed before any code)

1. **Ask 1Password for agentic-autofill access** as a third-party agent
   platform: through the Developer Slack or community linked from
   https://www.1password.dev/agentic-autofill, or 1Password's partnerships
   team. Ask:
   - whether a hosted agent platform whose browser runs on a cloud computer
     (E2B or Cloudflare) can integrate, and on what terms;
   - which API or SDK the integration uses, and how the encrypted channel
     reaches a browser that is not on the owner's machine;
   - whether personal and family accounts can use it, or only Business accounts
     with the admin policy;
   - whether there is a sandbox or test account for development.
2. **Or decide to accept the desktop route's weaker promise.** That means one
   approval opens the whole account for up to 10 minutes. The desktop app must
   be running. A login's values cross the link to the cloud computer for one
   fill and are never stored. If accepted, change section 21 to say so, and
   this spec gains a phase 2b (below).

## 3. Implementation phases (after access is granted)

1. Provider: `AgenticAutofillOnePassword implements OnePasswordProvider` in
   `src/vault/onepassword.ts`, built from 1Password's integration documentation
   (not known yet); `onePasswordFor` returns it when `ONEPASSWORD_AGENT_SIGNIN`
   is `on`.
2. Settings: `getOnePassword` returns `available: true` when the flag is on;
   `connectOnePassword` starts 1Password's pairing and returns its URL;
   `disconnectOnePassword` removes the pairing.
3. Browser tool: when a sign-in page's origin has no vault login and
   1Password is connected, call `requestFill`; `pending` shows an approval card
   "Approve in 1Password"; `denied` tells the bot plainly.
4. Account deletion (`src/account/deletion.ts`): remove the pairing.

2b (only if the owner accepts the desktop route): the desktop app runs
`@1password/sdk` with `DesktopAuth`, resolves the login for one origin when the
cloud asks over the link, sends it in one frame, and drops it; the cloud types
it into the page and never stores it. The owner turns on the 1Password app's
setting for SDK integrations (Settings > Developer).

## 4. Required tests

- `vault-tools.test.ts`: the browser tool asks the provider only for origins
  with no vault login; `approved` fills, `denied` and `unavailable` say so to
  the bot, `pending` shows the approval card; no 1Password value appears in the
  bot's history, D1, the security log or any API response.
- `onePasswordFor({ ONEPASSWORD_AGENT_SIGNIN: "on" })` returns the real
  provider; unset returns `UnsetOnePassword`.
- `settings.test.ts` (bots-ui): `onePasswordRow` offers Connect only when
  `available` is not false (in place).
- Account deletion removes the pairing.

## 5. Exclusions

- A service-account route, or any standing 1Password token held by
  KnightCode.
- Copying 1Password items into the KnightCode vault.
- Running the SDK inside the Worker.

## 6. Validation

```bash
cd apps/bots
bunx vitest --run test/vault-tools.test.ts test/deletion.test.ts
(cd ../../packages/bots-ui && bunx vitest --run test/settings.test.ts)
npx tsc --noEmit -p tsconfig.check.json
```

Live (owner's 1Password, bots-dev): connect 1Password in Settings > Vault; ask
a T-bot to sign in to a site whose login is only in 1Password; approve on the
device; the bot is signed in; the network log and the bot's history contain no
password.

## Stop condition

Complete when the owner's 1Password fills a login for a bot on bots-dev with
an approval on the owner's device, the tests above pass, and no 1Password value
is stored or returned anywhere in KnightCode. Until then the screen says "Not
available yet" (verified live 2026-11-17).
