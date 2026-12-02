---
"@knightcodeai/cli": patch
---

Fixed `knightcode auth print-api-key --model` answering "Model not found" when the key comes from an environment variable or `models.json` instead of a stored sign-in.
