# The computer

Each account has one cloud computer that its bots share, each bot as its own
user with its own browser profile. It wakes when a bot needs it or you open the
Computer tab. A screen you can see keeps it awake; once no bot is working and
no screen is in view, it sleeps after ten idle minutes. After two hours awake,
only a working bot or you in control keep it up. Open tabs and sign-ins come
back when it wakes.

- Computer time is metered in five-minute blocks. At your spending limit the
  computer stops; chat keeps working.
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
