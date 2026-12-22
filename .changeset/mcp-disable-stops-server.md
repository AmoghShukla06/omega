---
"@omega/cli": patch
---

Fixed: `/mcp disable` and `/mcp reconnect <name>` in the full-screen chat end the server's process or connection. Before, it kept running until the chat ended, and one started by a reconnect kept running after it. A server that starts but cannot be loaded is stopped at once, and a tool that a server no longer offers after a reconnect is refused.
