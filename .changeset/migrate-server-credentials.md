---
"@omega/cli": patch
---

Fixed: `omega migrate` no longer copies credentials from an MCP server's command, arguments or URL into `.omega/mcp.json`, and no longer prints them. Each one becomes a `${NAME}`, and the preview lists the names to set. Before, only the values under `env` were replaced. Credentials inside hook commands and permission rules are masked too, and `.omega/mcp.json` is readable by its owner only.
