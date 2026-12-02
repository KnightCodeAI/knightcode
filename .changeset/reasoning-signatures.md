---
"@knightcodeai/cli": patch
---

Fixed reasoning signatures being dropped when an OpenAI-compatible endpoint such as OpenRouter sends them in a chunk without text, and separate reasoning entries being merged into one. Both broke replaying reasoning on the next turn.
