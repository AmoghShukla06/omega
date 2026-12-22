---
"@omega/cli": patch
---

Fixed: two MCP servers whose names give the same tool names, such as `a b` and `a_b`, no longer stop a chat from starting. The first one in the config is loaded, the other is left out, and a message names both. `omega mcp add`, `connect` and `add-json` now refuse such a name, and a name that differs from an existing one only in capital letters.
