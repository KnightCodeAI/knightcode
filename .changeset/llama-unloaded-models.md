---
"@knightcodeai/cli": patch
---

Changed `/model` to list every unloaded llama.cpp model when the router loads models on demand, with the context size the router reports instead of 128000. Signing in to llama.cpp no longer says no models are loaded before the list has arrived.
