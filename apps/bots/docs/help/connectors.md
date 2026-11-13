# Connected apps

Connect Apps lists every app bots can use: the makers' own servers, KnightCode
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
- Reads and writes each have a permission: automatic, needs approval, or off.
- Some apps sign in through a service that holds their tokens; the connect
  screen says so.
