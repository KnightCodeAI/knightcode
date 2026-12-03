---
"@knightcodeai/cli": patch
---

Fixed every loaded skill keeping the whole text of its `SKILL.md` in memory: only the name and description are kept now.
