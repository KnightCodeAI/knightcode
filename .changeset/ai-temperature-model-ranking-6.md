---
"@knightcodeai/cli": patch
---

Fixed the Bedrock provider silently ignoring a custom `fetch`; it now rejects the request with an error, since the AWS SDK cannot use one.
