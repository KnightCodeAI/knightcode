---
"@knightcodeai/cli": patch
---

Fixed transient provider failures ending the turn instead of being retried: Gemini `MALFORMED_RESPONSE` stops, Amazon Bedrock `Too many tokens` throttling, and gateway `upstream SSE stream failed` errors. An empty reply through OpenRouter is now retried only for `MALFORMED_RESPONSE`, not for every unknown stop reason.
