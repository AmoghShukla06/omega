---
"@omega/cli": patch
---

Fixed: `omega chat` no longer crashes with `name is not defined` after an MCP server fails while the chat is open. When a loaded server exited or timed out during a tool call, the next refresh of the process list threw and closed the TUI. The running turn and the unsent draft were lost. The server is now listed with its failure and the chat keeps running.
