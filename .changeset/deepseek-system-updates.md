---
"@knightcodeai/cli": patch
---

Fixed DeepSeek prompt updates being sent in the wrong form: `deepseek-flash` now gets them in place mid-conversation and keeps its cached prefix, and `deepseek-v4-pro`, which moves them to the front anyway, gets one merged leading prompt.
