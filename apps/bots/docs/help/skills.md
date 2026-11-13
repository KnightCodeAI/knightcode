# Skills

A skill is written know-how a bot reads when it does that task: the steps, when
to use it, what to check and when to ask first. Only each skill's one-line
description sits in the bot's prompt until it is used.

- Your skills are every bot's; a skill a bot saves stays with that bot until you
  share it.
- After a multi-step task, ask the bot to save it as a skill.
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
