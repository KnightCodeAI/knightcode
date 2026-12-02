---
"@knightcodeai/cli": patch
---

Fixed `@` file suggestions for names that start with `-`: `@-test` found nothing, and `@-u` listed ignored files.
