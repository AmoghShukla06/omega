---
"@omega/cli": patch
---
Fixed: `/plugins` in chat now lists the installed plugins: id, version, whether each can run, its MCP servers and prompt commands, and anything its manifest declares that Omega does not load. It showed only three general rows before. `/plugins list` works too, and `/plugins --json` has the same rows as `omega plugins list --json` under `installed`.
