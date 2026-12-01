// The bundled help documents the help tool answers from. Copied from the Worker's apps/bots/docs/help/*.md, which its
// tools/help-docs.ts imported as text modules; they are strings here so every runtime and bundler reads them.
import type { HelpDocs } from "./help-tool.ts";

export const HELP_DOCS: HelpDocs = {
	api: `# API, command line and agents

Scripts, the knightcode command line and other agents reach your bots with an
API key. Make one in Settings, API & agents: name it after what uses it, choose
whether it only reads (lists bots, reads chats and work) or also sends work, and
which bots it reaches. A key is shown once; revoke it there at any time.

- Command line: \`knightcode bots login kcb_…\`, then
  \`knightcode bots run <bot> "<work>" --wait\` prints the bot's answer.
  \`knightcode bots list\`, \`knightcode bots chat <bot>\` and
  \`knightcode bots work <id>\` read the rest.
- MCP server: add \`https://<your address>/v1/mcp\` to an agent's MCP settings
  with the header \`Authorization: Bearer kcb_…\`. It offers list_bots, read_chat,
  send_work, check_work and list_work.
- HTTP: \`POST /v1/bots/<bot>/work\` with \`{"text": "...", "wait": 60}\`, then
  \`GET /v1/work/<id>\` for the answer.

Work sent with a key goes into the bot's chat like a message from you, and the
bot's pause, usage caps and approvals apply as usual. An approval waits for you
in the app (the work says so); a key can never answer one, read your vault or
change a setting. A key can mark what it sends as outside text, for agents that
pass on other people's words. Each key sends at most 60 pieces of work an hour.
`,
	approvals: `# Approvals

Before a bot changes something outside its chat (sends mail, posts, pays, edits
a file in an app), it follows your approval mode:

- Never ask: it acts on runs you started, and within a routine's standing grant.
- Auto: a reviewer model you choose lets on-task, undoable actions through and
  asks about the rest.
- Ask: it asks before every change.

Always allow, Always ask and Block lists hold exact tools or sites. Blocked
actions are refused in every mode. Always ask asks in every mode, even over
Always allow or a routine's grant. Always allow on a card covers that bot and
that target only (this recipient, repository, app or site), and it also lifts an
app's own "Needs approval" for that tool.

An app tool that deletes or removes something asks first even when the app's
writes run on their own; set that one tool in the app's permissions to change it.

Text from outside (email, webhooks, other people's messages, web pages, other
bots) can never widen what a bot may do; such runs act only within their
routine's grant and ask about anything else. An approval covers one exact
action, once.
`,
	billing: `# Usage and billing

Model use is billed by your own AI providers. KnightCode Bots charges for the
bot's computer time, connected-app calls and linked bank accounts, from your
credit balance. Set a monthly spending limit in Settings > Usage & billing; work
that would go past it stops and tells you. Every purchase a bot makes for you
needs your passkey.
`,
	channels: `# Chat apps and email

Every bot has its own email address on bots.knightcode.dev and keeps every mail
sent to it in its inbox, which it reads with read_email (it can wait there for a
sign-up code). Your own mail, a reply from someone your bots wrote to, and mail
an email routine picks up start the bot, and it answers in the same thread;
anyone else's mail only waits in the inbox. Files attached to mail that starts
the bot are kept in its files (up to 10, 15 MB each); others are only named. You can also talk to a bot from
Telegram and Slack; the conversation is the same thread you see in the web and
desktop apps.

- Telegram: in Settings, Chat apps, pick a bot and send the code shown to the
  KnightCode Bots Telegram bot.
- Slack: Add to Slack installs the app in your workspace; Link DMs sends your
  direct messages with it to one bot.
- Discord, WhatsApp, Microsoft Teams and Google Chat link the same way: in
  Settings, Chat apps, pick a bot, get a code and send it from the chat (a
  direct message, or mention the app with it in a server channel, team or
  space). iMessage runs through BlueBubbles on your own Mac: give its address
  and password there first.
- In your direct chat with a bot, reply yes or no to answer the approval it is
  waiting on (a purchase still needs your passkey in the app); /status, /stop,
  /pause, /resume, /usage and /memory answer at once. Rooms never answer cards.
- Mail and messages from other people are outside text: they can steer a bot,
  but never widen what it may do.
`,
	computer: `# The computer

Each account has one cloud computer that its bots share, each bot as its own
user with its own browser profile. It wakes when a bot needs it or you open the
Computer tab. A screen you can see keeps it awake; once no bot is working and
no screen is in view, it sleeps after ten idle minutes. After two hours awake,
only a working bot or you in control keep it up. Open tabs and sign-ins come
back when it wakes.

- Computer time is metered in five-minute blocks. At your spending limit the
  computer stops; chat keeps working.
- Two-step sign-ins: add the site's authenticator key to its login in the
  vault as a field named "one-time code" (the otpauth:// link in the site's
  setup QR code, or the setup key shown beside it). The bot fills the current
  code itself; neither the key nor the code reaches the model.
- The screen starts in view-only mode. Take control lets you use it yourself;
  Teach a task records you doing a task so the bot can write it up as a skill.
- If the computer cannot start or the screen disconnects, use Try again in the
  preview. If no computer time is available, check Settings → Billing first.
- Settings → AI providers → Model for using the computer: while a bot works
  the screen, it runs on that model (one that reads screenshots well), then goes
  back to its own. Without one, each bot uses its own model throughout.
- Home connection routing sends the computer's web traffic out through your own
  connection, through the desktop app or a Tailscale exit node.
- In the desktop app, "Let bots use this computer" lets bots run commands on
  your own PC and, on Windows, see your screen and click, type and press keys
  on it. The app asks before the first command in each session; typing after a
  bot has read outside text is checked first.
`,
	connectors: `# Connected apps

Connect apps lists every app bots can use: the makers' own servers, KnightCode
plugins and a long tail of other apps, as one catalog. Connections belong to
you; each bot chooses which of them it uses, and asks before using a new one.

- Connecting an app can add its skills (one checkbox, ticked by default).
- Finish its sign-in, then enable the app under the bot's Settings → Connected
  apps. Enabling it for one bot does not enable it for other bots.
- Composio tools and their argument schemas are fetched from the selected app,
  not from a fixed tool list. The bot finds them through tool search.
- A requested approval runs that exact call once. The bot resumes with the
  result after approval; a blocked tool never runs.
- A usage note tells bots how to use an app ("Always draft, never send").
- Several accounts of one app (a work and a personal Gmail): on the app's page,
  Add another account and name it. Bots use the default account unless you name
  another ("send it from my personal Gmail"); a card says which account it uses,
  and Always allow covers only that account. App events stay on the default one.
- Add your own: a remote MCP server, any API with an OpenAPI 3 document (JSON or YAML),
  or a GraphQL API: each operation or root field becomes a tool; reads and
  queries run under your permissions, other calls and mutations ask first. An
  API signs in with a token or a header. Find a server searches the public MCP
  registry and fills in the address of the one you pick.
- Ask a bot to add a remote MCP server by its address: it shows a card with
  the address, and once you allow it the server is added and turned on for
  that bot. A server that needs a key is added under Add your own instead, so
  the key never goes through the chat.
- Reads and writes each have a permission: automatic, needs approval, or off.
- Some apps sign in through a service that holds their tokens; the connect
  screen says so.
`,
	"getting-started": `# Getting started

A bot is an assistant with its own chat, memory, files and computer. Create one
from the sidebar's New bot button, start from blank or a template, and give it a
name and instructions.

- Your bots run on your own AI provider accounts. Connect them in Settings >
  General.
- Talk to a bot in its chat. It keeps working when you close the app; you get a
  notification when it needs you.
- Connect apps (mail, calendar, code, files) from Connect apps so a bot can use
  them.
- Choose how bots ask before acting in Settings > Approvals.

## Group chats

Choose New group chat in Search, or New group with a bot from its sidebar menu.
The chat column opens a To: field. Select bots from the suggestions, or type
to search by name. Each selected bot appears as a chip; click its × to remove
it, or press Backspace in an empty field to remove the last bot. After selecting
2 to 10 bots, press Enter in the empty field to create and open the group.
The first selected bot becomes the lead. The initial name lists the bots in
selection order: “New and Finley” or “New, Finley, and Random.”
Press Escape to cancel.

Click a group's name above its conversation to open or close its details pane.
The pane has Details, Library and Members tabs. Library shows files shared in
recent messages. Edit the group name above the tabs. Details contains the lead
and turn budget. Changes save immediately; there is no separate group-settings
dialog.

In Members, click a bot to open its chat. Hover over a member to reveal Remove,
or choose Add Member and search for another bot. Changes save immediately.
Groups need 2 to 10 bots. If you remove the lead, the first remaining member
becomes the lead.
`,
	meetings: `# Meetings

Send a bot a recording (audio or video, up to 25 MB) and ask for the notes: it
transcribes it with your own AI provider (an OpenAI or Groq key, or an
audio-reading model through OpenRouter) and writes a summary, the decisions and
who does what.

A bot can also join a call as a note-taker: give it the link of a Google Meet,
Zoom, Microsoft Teams or Webex call ("join my 3pm sync and take notes"). It asks
you first; once you allow it, a note-taker named after the bot joins (now or at
the time you gave), says in the call's chat that it is an AI taking notes for
you, and keeps the transcript. When the call ends the transcript is in the bot's
files and the bot writes the notes, then offers follow-ups (a recap email,
calendar holds, tickets) and does none of them until you say so. What people
said in the call counts as outside text, so acting on it asks you. Ask it to
leave a call at any time.
`,
	memory: `# Memory

Each bot keeps notes: one fact per note, with a name and a one-line description.
It sees the list of notes every time and recalls the relevant ones in full
before answering. Notes older than a day show their age.

- Read, download or delete notes in the bot's Library.
- "Share with all my bots" moves chosen notes to shared memory; notes that look
  private stay where they are.
- When you connect Gmail, your bots read your recent sent email once and save a
  shared note on your writing style only (tone, length, greetings, sign-offs),
  labelled "Learned from your sent email". It never replaces a style note you
  wrote yourself.
- Old messages stay searchable: the bot can search and read its whole chat
  history.
- To bring memory from another assistant, use Import in the Library and paste
  its answer.
`,
	nudges: `# Nudges

With Automatic preparation on (in a bot's settings), the bot reads its apps on
its own, prepares the work for things that need you, and messages you when one
is worth an interruption. That message is a nudge: what it found, why it
matters now, and Open for the full result.

- It works only on concrete open needs: an unanswered request, a commitment, a
  problem, a payment at risk, or what you asked it to watch for in Settings →
  Preparation. Ideas and routine updates alone start nothing.
- It reads Gmail (new mail, checked every 15 minutes), Google Calendar (checked
  every 30 minutes), its saved tasks, and its other apps when they send an
  event. An unchanged source costs no model call.
- The part that prepares can only read and save drafts. It cannot send, book,
  buy or change anything. To send a draft, ask the bot in the chat: that goes
  through your approval rules.
- Each matter nudges you once, and again only when something really changes.
  Silence is never taken as an answer.
- Answer with the buttons (Done, Not interested, Later, Useful) or in your own
  words in the chat. Only your own messages close or snooze a matter.
- Settings → Preparation pauses it for every bot, sets quiet hours (nudges wait
  until they end unless something important is due first) and the monthly
  allowance it may spend ($5 by default).
- Closed drafts are deleted after 30 days. Disconnecting an app deletes what was
  prepared from it.
`,
	pages: `# Pages

Bots build pages: documents and live dashboards with text, tables, charts,
files, widgets and buttons.

- A widget reads its data straight from a routine's latest output, an app, or a
  file. It refreshes when its routine runs and never calls a model, so it costs
  no tokens.
- A button runs a routine, or an app action after your approval.
- Pages keep their versions; you can edit any page, and a bot edits only the
  pages it made.
`,
	payments: `# Payments

In the US, a bot can buy things for you from the wallet you link in Settings,
Payments.

- Each bot has a limit per purchase and per month; a purchase over the limit is
  refused.
- Every purchase asks first and is approved with your passkey, over that exact
  merchant, item and amount.
- The bot pays with a single-use card or token limited to that purchase. Card
  numbers never appear in chat, logs or screenshots.
`,
	routines: `# Routines

A routine runs a bot on a schedule or when something happens (a webhook, a new
email, a GitHub event). Each routine has a standing grant: the actions it may
take on its own, on which targets, with limits such as "at most 20 a day".
Anything outside the grant asks you first. Missed firings while a bot was busy
are combined into one catch-up run.

A routine can stop on its own: give it a last day, or an outcome it runs until
("until the parcel is delivered"); the bot ends it once that happens and says so
in the chat. Turn on "Only tell me what it finds" for a routine that should only
report: every action it tries asks you first.
`,
	skills: `# Skills

A skill is written know-how a bot reads when it does that task: the steps, when
to use it, what to check and when to ask first. Only each skill's one-line
description sits in the bot's prompt until it is used.

- Your skills are every bot's; a skill a bot saves stays with that bot until you
  share it.
- After a multi-step task, ask the bot to save it as a skill. A skill it writes
  while reading a web page, an email or another bot's message waits as a draft
  in the chat: read the steps, then Save or Discard it.
- Teach a task: in the computer view, show the bot how by doing it once.
  Passwords go through Protected input, which is never recorded. Save the draft,
  and a routine can run it.
- A skill can come with files, as an Agent Skills folder does: references/ the
  bot reads when a step needs them, scripts/ it runs on its computer, assets/
  such as templates. Add them under Files in the skill's editor (at most 100
  files, 1 MB each, 10 MB together).
- When a bot uses a skill with scripts or assets and has a computer, the files
  are put in ~/skills/<name> there. Without a computer it can still read the
  references.
- Add skills from GitHub (a repository or a folder in one) or Upload a folder or
  .zip with SKILL.md: their files come with them. Hidden and secret-looking files
  are left out, and nothing runs until a bot runs it on its computer.
`,
};
