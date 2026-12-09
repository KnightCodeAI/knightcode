---
"@knightcodeai/cli": minor
---

Changed codemode to point the model at `api()`: scripts call `api(...)` for a namespace's signatures, a tool by name in any spelling, or a search, as compact TypeScript. The `codemode` description is about a third as long and fixed per session; the tools and namespaces scripts can call move to a `codemode` system prompt section, which also lists connected MCP servers, and `codemode.inlineBudget` defaults to 0.
