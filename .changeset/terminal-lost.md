---
"@knightcodeai/cli": patch
---

Fixed KnightCode exiting without saving the turn when its terminal goes away, for example when the Windows console host exits. It now saves the session, lets extensions shut down, and the next start says why it exited. A failed write to a child process is reported as a crash instead of ending KnightCode silently.
