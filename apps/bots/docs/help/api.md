# API, command line and agents

Scripts, the knightcode command line and other agents reach your bots with an
API key. Make one in Settings, API & agents: name it after what uses it, choose
whether it only reads (lists bots, reads chats and work) or also sends work, and
which bots it reaches. A key is shown once; revoke it there at any time.

- Command line: `knightcode bots login kcb_…`, then
  `knightcode bots run <bot> "<work>" --wait` prints the bot's answer.
  `knightcode bots list`, `knightcode bots chat <bot>` and
  `knightcode bots work <id>` read the rest.
- MCP server: add `https://<your address>/v1/mcp` to an agent's MCP settings
  with the header `Authorization: Bearer kcb_…`. It offers list_bots, read_chat,
  send_work, check_work and list_work.
- HTTP: `POST /v1/bots/<bot>/work` with `{"text": "...", "wait": 60}`, then
  `GET /v1/work/<id>` for the answer.

Work sent with a key goes into the bot's chat like a message from you, and the
bot's pause, usage caps and approvals apply as usual. An approval waits for you
in the app (the work says so); a key can never answer one, read your vault or
change a setting. A key can mark what it sends as outside text, for agents that
pass on other people's words. Each key sends at most 60 pieces of work an hour.
