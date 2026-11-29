---
"@knightcodeai/cli": minor
---

Added support for MCP servers on the stateless 2026-07-28 protocol revision. KnightCode still sends `initialize` first and switches to the stateless revision only when a server rejects it; set `"protocol": "2026-07-28"` on a server in `mcp.json` to use only the stateless revision.
