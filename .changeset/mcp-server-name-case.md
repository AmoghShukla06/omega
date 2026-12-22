---
"@omega/cli": patch
---

Fixed: when a config holds two MCP servers whose names differ only in capital letters, `omega mcp enable`, `disable` and `test`, and `/mcp enable`, `disable` and `reconnect` in the chat, act on the server you typed. Before, they acted on the first match, so disabling `Echo` turned off `echo`. A name that matches only without its capital letters still works when one server matches. `/mcp add` refuses a name whose tools would share the names of another server's.
