---
"@omega/core": minor
"@omega/cli": patch
---

Fixed: when a plugin's MCP server stops during a chat, Omega now checks the plugin again before it starts the server again. A plugin whose files changed since you approved them, or that you disabled or removed, is not started: the tool call fails with the same message chat startup prints. Before, only the first start was checked.

Added: `McpStdioClientOptions` takes `beforeStart`, a function called before each start of the server process. When it throws or rejects, no process starts and the request fails with that error.

Upgrade: nothing to change. `beforeStart` is optional, and a client without it starts its server as before.
