---
"@knightcodeai/cli": patch
---

Fixed garbled colors under GNU screen when the outer terminal set `COLORTERM=truecolor`. KnightCode now uses 256 colors when `TERM` starts with `screen`, unless `KNIGHTCODE_TRUE_COLOR=1` is set.
