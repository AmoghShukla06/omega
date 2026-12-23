---
"@omega/cli": patch
---

Fixed: `omega chat --json` now says how a shell command ended. Each `shell` or `terminal_exec` entry in a turn's `toolResults` has an `exitCode`, and its `summary` reads `exit 1` instead of `ok` when the command exited 1. `ok` keeps its meaning: the command ran.
