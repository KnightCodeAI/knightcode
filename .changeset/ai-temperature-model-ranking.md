---
"@knightcodeai/cli": patch
---

Fixed requests failing on models that reject `temperature`: Claude Opus 4.7 and later, Sonnet 5 and Haiku 5.5 on OpenAI-compatible gateways and Bedrock, GPT-5.1 to GPT-6 unless reasoning effort is `none`, the first GPT-5 and o-series models, and every `openai-codex` model. `models.json` `compat.supportsTemperature` now works on every chat API and accepts `"effort-none"`.
