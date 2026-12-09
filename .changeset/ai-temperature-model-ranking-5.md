---
"@knightcodeai/cli": patch
---

Fixed `knightcode update` installing a separate copy of a project package entry with `autoload: false` that only filters a global package, and update checks reporting updates for that unused copy.
