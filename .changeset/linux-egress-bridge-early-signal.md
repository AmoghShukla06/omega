---
"@omega/core": patch
---
Fixed: on Linux with `network: "egress"`, a SIGTERM, SIGINT or SIGHUP that arrives just as a command starts keeps the command from starting or reaches it, and the exit status is `128 + n`.
