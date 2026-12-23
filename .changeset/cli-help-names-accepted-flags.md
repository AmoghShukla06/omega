---
"@omega/cli": patch
---

Fixed: three help lines now name the flags their commands accept. `omega memory mcp` no longer lists `--http` and `--port`: it serves over standard input and output only. `omega optimize --generate` shows `--plan`, the file it reads the agent and eval suites from. `omega agent-mailbox send`, `claim` and `ack` show `--caller`.
