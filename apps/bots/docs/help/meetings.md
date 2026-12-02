# Meetings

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

Joining calls needs the service's note-taker (Recall.ai) to be set up. Where it
is not, the bot says so when you ask it to join, and recordings still work.
