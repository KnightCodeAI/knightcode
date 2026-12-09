---
"@knightcodeai/cli": patch
---

Fixed the llama.cpp model list staying empty when the server is configured only through `LLAMA_BASE_URL`: the catalog refresh now uses the environment variable without a stored `/login` credential.
