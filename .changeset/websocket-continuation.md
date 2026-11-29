---
"@knightcodeai/cli": patch
---

Fixed ChatGPT subscription WebSocket sessions resending the full conversation on every turn once the context grew enough to shrink the output token limit.
