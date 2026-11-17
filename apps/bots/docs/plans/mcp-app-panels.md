# MCP App panels: a server's interactive panel in the chat

Status: built 2026-11-17 (owner's go-ahead the same day); the dev sandbox
hostname is owed by the owner (section 2), and the live check finishes once it
resolves. "As built" below records where the build differs from the plan.
Date: 2026-11-17

**Goal:** When a bot calls a tool from a directly reached MCP server (a
shipped one or the owner's own) and the tool declares an MCP App
(`_meta.ui.resourceUri`, a `ui://` resource), the chat shows that app's panel
under the tool call. The panel is served from a separate sandbox origin under
a strict content security policy. It receives the tool's input and result,
and any tool it calls goes through the same approval gate as the model's own
calls (design section 9, section 13).

**Architecture:** The Worker already has the pieces at the edges and nothing
in between. This package adds the middle:
- discovery keeps a tool's app;
- a call to such a tool reads the `ui://` resource and stores its HTML;
- the BotObject writes an `app-panel` card;
- the Worker serves the HTML on the sandbox host behind a short-lived signed
  path;
- the shared UI runs the host side of the MCP Apps protocol, adapted from the
  desktop coding app's bridge.

## As built (2026-11-17)

- Sandbox origin: `https://sandbox-<app host>` for every environment
  (`sandboxOrigin` in `src/connectors/mcp-apps.ts`), so production is
  `sandbox-bots.knightcode.dev` (a second custom domain in `wrangler.jsonc`)
  and dev is `sandbox-bots-dev.knightcode.dev`. The Worker and the desktop app
  derive it the same way, so there is no `SANDBOX_ORIGIN` variable and no
  `getAccount` field; the client takes the origin from the `getPanelUrl` answer.
  `BotsApp`'s unused `sandboxOrigin` prop is removed.
- Panel route: `GET <sandbox>/panel/<token>` (`/p/` is taken by shared pages).
  The token is HMAC-signed with `SESSION_SECRET`, names the account and the
  body's SHA-256, and lasts an hour. Anything else on the sandbox host is 404.
  `frame-ancestors` is the app origin and `DESKTOP_ORIGIN`, plus `PANEL_ANCESTORS`
  (comma-separated, development only): the desktop dev app's renderer runs at
  its Vite server (`http://localhost:5174`), not `app://desktop`.
- Card: `{ appId, title, tool, resource, input?, result? }`, with `input` and
  `result` as JSON text (Durable Object RPC cannot carry `unknown`), each up to
  64 KB.
- Bridge: a compact host in `packages/bots-ui/src/chat/panel-bridge.ts` with
  the same messages as the desktop bridge (`ui/initialize`, `initialized` then
  tool input and result, `tools/call`, `ui/open-link`, size changes, `ping`,
  inline display only). The desktop bridge is tied to the coding app's thread
  types, so it was not moved. `tools/call` goes to `appAction`, which always
  asks the owner; the panel is told it went for approval.
- A tool whose `visibility` leaves out `"model"` is not offered to the model.
- Not built: an app's declared `_meta.ui.csp` domains (the policy stays
  `connect-src 'none'`). Add them when a real panel needs a network origin.
- Local test server for live checks: `test/emulators/mcp-server.ts` at `/apps`
  (`startMcpServer(8799)`), allowed in dev by `EMULATE_MCP_URL` in `.dev.vars`.
  The add-server form takes https only, so it is added with the
  `addCustomServer` API.

## 0. Mandatory reading

- `apps/bots/docs/design.md` section 9 (interactive panels from MCP servers;
  "the desktop bridge's protocol and rendering code is reused through a host
  adapter, but its approval path is not").
- `apps/bots/src/connectors/mcp-apps.ts` (whole file): `SANDBOX_HOST`,
  `panelPolicy`, `panelResponse`, `isSandboxRequest`. **None of these is
  called anywhere today.**
- `apps/bots/src/connectors/mcp-servers.ts:20` (`ServerTool`: no `_meta`, so a
  tool's app is dropped at discovery), `apps/bots/src/connectors/mcp.ts`
  (`callMcpTool`), `apps/bots/src/connectors/mcp-tools.ts`
  (`mcpServerTools`: the result reaches the model as text through
  `takeResult`).
- `apps/bots/src/bot/bot-object.ts:2128` (`appAction`, already gated with
  `alwaysAsk`), `:949` (`takeResult`).
- `packages/bots-protocol/src/entities.ts:910` (the `app-panel` card),
  `packages/bots-ui/src/chat/McpAppFrame.tsx`,
  `packages/bots-ui/src/chat/cards/CardView.tsx:98`,
  `packages/bots-ui/src/app.tsx` (`sandboxOrigin`).
- Reuse, do not re-derive: `packages/cli/src/extensions/mcp/tools.ts:80-95`
  (`mcpAppOf`, `visibilityOf`), `apps/desktop/src/renderer/mcp-app-bridge.ts`
  (the host side: `ui/initialize`, `ui/notifications/initialized`,
  `tools/call`, `ui/open-link`, size changes, protocol `2026-01-26`),
  `apps/desktop/src/main/mcp-apps.ts` (`cspSource`: checking an app's declared
  `_meta.ui.csp` domains).
- `apps/bots/web/src/main.tsx:25` and
  `apps/desktop/src/renderer/bots/mount.tsx:27`: the two `BotsApp` mounts, both
  without `sandboxOrigin`.
- `C:\Users\Raghav\.cloudflared\knightcode-bots-dev.yml`: the dev tunnel's
  ingress.

## 1. Problem

TEST-PLAN B6 reported "panels never render because no host passes
`sandboxOrigin`". That is true, but passing it would still show nothing:

1. **No card is ever made.** `rg -n '"app-panel"' apps/bots/src` matches only
   the read in `appAction`. No code writes one.
2. **The tool's app is dropped at discovery.** `ServerTool` keeps name,
   description, read and inputSchema; `_meta.ui.resourceUri` is lost.
3. **Nothing serves a panel.** `panelResponse` and `isSandboxRequest` are
   exported and unused; `worker.ts` has no sandbox route.
4. **No host side of the protocol.** `McpAppFrame` forwards every message as
   an action. A real MCP App (built with the ext-apps SDK) sends
   `ui/initialize` and waits for the answer before it draws anything; nothing
   answers it, so the panel would stay blank.
5. **No dev sandbox origin.** `SANDBOX_HOST` is
   `sandbox.bots.knightcode.dev`, a second-level subdomain. The dev tunnel's
   Universal SSL certificate covers only `*.knightcode.dev`, so the dev
   sandbox must be one level deep.

## Decisions (fixed)

| Question | Decision | Rejected, and why |
|---|---|---|
| Dev sandbox origin | `https://sandbox-bots-dev.knightcode.dev`, a second hostname on the same dev tunnel, routed to the Worker on :8787 | `sandbox.bots-dev.knightcode.dev` (two levels: no Universal SSL certificate); a separate localhost port (an `http://localhost` frame works only on the owner's machine and never in the phone or desktop checks) |
| Production sandbox origin | `sandbox.bots.knightcode.dev` as a Workers custom domain (it gets its own certificate). Owner to consider a separate registrable domain later | Same-site is acceptable today because the session cookie is host-only (`src/auth/util.ts:68`, no `Domain`), so the sandbox never receives it |
| How the origin is configured | `SANDBOX_ORIGIN` var in `wrangler.jsonc` (prod) and `.dev.vars` (dev); `isSandboxRequest` compares the request's origin with it; the client learns it from `getAccount` (new optional `sandboxOrigin` field) and both mounts pass it to `BotsApp` | Hard-coding per build (the desktop app talks to dev or prod by `KNIGHTCODE_BOTS_ORIGIN`, so the origin must come from the server it talks to) |
| Where the HTML lives | R2 under `panels/<accountId>/<sha256>.html`, written once per distinct resource body, at most 512 KB | The BotObject's SQLite (a large body in a hot table); fetching the resource from the MCP server on every view (the server may be down, slow, or changed since the call) |
| Panel URL | `<sandbox>/p/<token>` where the token is an HMAC (existing ticket key) over `accountId`, `botId`, `entryId`, the hash and a 1-hour expiry; the card stores no URL, and the client gets a fresh one from a new `getPanelUrl` call | A permanent URL in the card (anyone with chat history could load it forever) |
| Content security policy | `panelPolicy(appOrigin)` plus the app's declared `_meta.ui.csp` domains, each passed through a copy of `cspSource` (moved to a shared package, not duplicated) | Allowing any declared value as written |
| Protocol host | Move the transport-free part of `mcp-app-bridge.ts` into `packages/mcp-apps-host` (or `packages/bots-ui/src/chat/mcp-app-host.ts` if the desktop keeps its copy), behind a `BridgeHost` adapter; Bots implements `callTool` with `appAction`, `openLink` with `LinkGuard`, `message` as a chat message from the owner | Writing a second protocol implementation |
| Tool calls from the panel | `tools/call` goes to `appAction`, which already gates with `alwaysAsk`; only tools whose `visibility` includes `"app"` | Calling the server directly from the panel (it has `connect-src 'none'`) |
| Which servers | Directly reached servers only (shipped and the owner's own). Composio and plugin apps do not offer MCP Apps | Composio (no `_meta.ui` in its tool list) |

## 2. Owner actions

1. **Go-ahead**: this is a feature package (about 10 files plus a moved
   bridge), not a one-line wiring fix; confirm it should be built before the
   overnight run, or after.
2. **Dev DNS and ingress**: add `sandbox-bots-dev.knightcode.dev` to the dev
   tunnel. Either the agent runs `cloudflared tunnel route dns <tunnel>
   sandbox-bots-dev.knightcode.dev` (the cert in `~/.cloudflared` allows it)
   and adds an ingress rule to `knightcode-bots-dev.yml` pointing at
   `http://localhost:8787`, or the owner does both. The tunnel then needs a
   restart.
3. **A test server with a panel**: a public MCP server that ships an App, or
   the agent adds one to `test/emulators/mcp-server.ts` and runs it locally as
   the owner's own server for the live check (it must be reachable from the
   Worker: use the dev tunnel or a third hostname).

## 3. Implementation phases and files

1. Discovery: `ServerTool.app?: { resourceUri: string; visibility: ("model" | "app")[]; csp?: DeclaredCsp }`
   filled with the shared `mcpAppOf` (`mcp-servers.ts`).
2. Call: in `mcpServerTools`, a tool with an app also reads its resource
   (`resources/read`, `text/html;profile=mcp-app`), stores it to R2, and
   returns the structured result to the BotObject. The BotObject writes an
   `app-panel` card `{ appId, title, resource: <hash>, toolInput, toolResult }`
   under the tool call (`bot-object.ts`, `entities.ts`: the card gains
   `resource`, loses the stored `appUrl`).
3. Serving: `worker.ts` routes `isSandboxRequest` first. `GET /p/<token>`
   checks the token, reads R2 and answers with `panelResponse`. Anything else
   on the sandbox host is a 404. New `getPanelUrl` API route.
4. Client: the shared bridge host in `McpAppFrame`. It answers
   `ui/initialize` with host context and styles, then sends the tool input and
   result once initialized. It handles `tools/call` through `appAction` and
   `ui/open-link` through `LinkGuard`, and resizes between 48 and 720 px.
5. Origin: `SANDBOX_ORIGIN` var, `getAccount.sandboxOrigin`, both mounts pass
   it.

## 4. Required tests

New file `apps/bots/test/mcp-app-panels.test.ts`, with
`test/emulators/mcp-server.ts` gaining a tool that declares
`_meta.ui.resourceUri: "ui://counter/app.html"` and the resource itself:

- discovery keeps the app; a tool without one has none;
- a call to that tool writes one `app-panel` card with the input and result,
  and stores the HTML once for two calls with the same body;
- `GET <sandbox>/p/<token>` answers the HTML with the panel CSP and
  `frame-ancestors <app origin>`; an expired, altered or other account's token
  is 404; the sandbox host serves nothing else; the app host never serves a
  panel;
- a declared `connectDomains` entry reaches the CSP rewritten; an invalid one
  is refused;
- `appAction` with a `tools/call` for an app-visible tool asks the owner;
  a model-only tool is refused;
- bots-ui: the bridge answers `ui/initialize`, sends nothing before
  `initialized`, ignores messages from another window or origin
  (`McpAppFrame` tests beside `packages/bots-ui/test/chat.test.ts`).

## 5. Exclusions

- Panels for Composio or plugin apps.
- Fullscreen display mode (inline only; the desktop bridge's fullscreen stays
  in the coding app).
- A separate registrable domain for production (owner decision, later).

## 6. Validation

```bash
cd apps/bots
bunx vitest --run test/mcp-app-panels.test.ts test/connectors.test.ts test/mcp-servers.test.ts
(cd ../../packages/bots-ui && bunx vitest --run)
npx tsc --noEmit -p tsconfig.check.json
rg -n "isSandboxRequest|panelResponse" src/worker.ts   # expect: matches
```

Live (bots-dev, Claude in Chrome, and the desktop app): add the panel test
server as the owner's own server; on a T-bot ask it to use the panel tool; the
panel draws under the tool call in the web app and in the desktop app; a
button in the panel that calls a tool shows an approval card; the panel's
frame URL is on `sandbox-bots-dev.knightcode.dev`; remove the server.

## Stop condition

Complete when the tests above pass, the panel draws live on bots-dev in both
hosts with its frame on the sandbox origin, a panel tool call is gated, and
TEST-PLAN row 21.18 can run.
