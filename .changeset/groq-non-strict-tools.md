---
"@knightcodeai/cli": patch
---

Fixed Groq models failing with a 400 error such as `missing properties: 'timeout'` when they left out an optional tool argument: tools are now sent to Groq without strict mode, which it does not enforce for tool calls.
