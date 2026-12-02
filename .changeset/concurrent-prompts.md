---
"@knightcodeai/cli": patch
---

Fixed two prompts sent to an idle session at the same moment both starting a run. The second one is now queued into the first run.
