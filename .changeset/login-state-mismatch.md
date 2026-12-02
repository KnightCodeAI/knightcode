---
"@knightcodeai/cli": patch
---

Fixed a second browser sign-in in the same process failing with `State mismatch.` and then hanging. Closing the sign-in server now drops connections the browser kept open.
