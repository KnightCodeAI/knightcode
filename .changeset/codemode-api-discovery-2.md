---
"@knightcodeai/cli": patch
---

Fixed every request failing when an MCP tool with `direct` exposure has a parameter name providers reject (such as `$vectorSearch`); such a tool is now reached from codemode, and `/mcp` says so.
