---
"@knightcodeai/cli": patch
---

Fixed sessions that outgrow OpenCode Go's 48 MiB request limit retrying the same request. The error is now treated as a full context, so the session compacts and continues.
