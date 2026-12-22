---
"@omega/cli": patch
---

Fixed: an MCP server that never answers no longer stops `omega chat` from starting. While it waits it says so. The chat opens after at most 5 seconds, names each server that is still connecting, and adds its tools when it answers or says why it failed. Time spent on MCP servers does not count against the 30-second startup limit, which still ends a start that is stuck for another reason (`OMEGA_TUI_STARTUP_TIMEOUT_MS` changes it).

- When a start does fail, the messages typed while it was starting go back to the input box in full instead of being quoted in a shortened form.
- A start that fails or is closed before it finishes stops the MCP servers it launched.
