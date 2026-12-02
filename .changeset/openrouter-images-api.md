---
"@knightcodeai/cli": patch
---

Changed OpenRouter image models to use two APIs: `openrouter-chat-images` for chat completions and `openrouter-images` for OpenRouter's images endpoint. Saved model lists are converted. Custom image models that used `openrouter-images` for chat completions need the new name, and `size` is now sent to the images endpoint as `resolution`.
