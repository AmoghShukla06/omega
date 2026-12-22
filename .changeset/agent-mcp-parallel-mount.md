---
"@omega/agent-harness": patch
---

Changed: an agent run with several `mcp.servers` now starts them all at once instead of one after another, so the run waits about as long as its slowest server takes to start rather than all of them added together. Tools still arrive in config order, with the same names, read-only classes, 64-tool limit and errors as before: when servers fail, the error is the one from the first failing server in config order. Every server's `cwd` is checked before any server starts, and no server after one with a bad `cwd` is started. Apart from that, all servers start even when one fails: a server that fails while starting has its error returned only once every other started server has finished starting or timed out (each within its `requestTimeoutMs`), and each started server is stopped before the error is returned.

Fixed: a run canceled while its MCP servers are still starting now stops every server it started, including one that ignores `SIGTERM`, and starts none after the cancel. Before, a server still in its handshake was sent `SIGTERM` only and could keep running.
