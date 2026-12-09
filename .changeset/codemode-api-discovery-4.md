---
"@knightcodeai/cli": patch
---

Fixed codemode scripts failing with "Did you mean" when they write a tool name in another case or punctuation (`tools.Bash`, `tools.MCP__Docs__search`); the script now calls that tool and waits for its MCP server.
