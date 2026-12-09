---
"@knightcodeai/cli": patch
---

Fixed a `keybindings.json` with invalid JSON being ignored without a message; KnightCode now shows a warning with the file path and parse error at startup and after `/reload`.
