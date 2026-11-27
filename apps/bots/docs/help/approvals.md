# Approvals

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
