---
"@omega/cli": patch
---

Fixed: `omega migrate detect`, `omega migrate apply --dry-run` and the migration wizard in chat show the whole command of each MCP server, with its arguments. Before, they showed only the program, so a server that runs `sh -c "…"` read `sh`. Credentials stay replaced by a `${NAME}`, and a control character is shown as `\xHH`. The wizard shows every server, and says how many other items it leaves out.
