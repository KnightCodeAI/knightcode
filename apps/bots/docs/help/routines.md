# Routines

A routine runs a bot on a schedule or when something happens (a webhook, a new
email, a GitHub event). Each routine has a standing grant: the actions it may
take on its own, on which targets, with limits such as "at most 20 a day".
Anything outside the grant asks you first. Missed firings while a bot was busy
are combined into one catch-up run.

A routine can stop on its own: give it a last day, or an outcome it runs until
("until the parcel is delivered"); the bot ends it once that happens and says so
in the chat. Turn on "Only tell me what it finds" for a routine that should only
report: every action it tries asks you first.
