---
"@knightcodeai/cli": patch
---

Fixed sessions opened from another folder being treated as stored in a custom `--session-dir`, which made `/new`, `/fork` and `/clone` save into the old project. New sessions now go to the custom folder only when you set one, otherwise to the default folder of the session directory. `SessionManager.getCustomSessionDir()` returns the custom folder.
