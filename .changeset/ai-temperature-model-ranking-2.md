---
"@knightcodeai/cli": minor
---

Added model ranks and labels: `/model` and `/scoped-models` show where a model comes from and rank secondary entries below similar ones, and llama.cpp lists loaded models first, then presets and `--models-dir` models, other downloads, and a preset's cache copies and draft models (labelled `same repo as <preset>` and `draft for <preset>`). Extension providers can set `rank` and `label`.
