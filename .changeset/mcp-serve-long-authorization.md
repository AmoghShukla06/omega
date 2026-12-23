---
"@omega/core": patch
---

Fixed: a served MCP endpoint (`serveMcpHttp`, `omega mcp serve --http`) reads the `Authorization` header in step with its length. The same tokens are accepted as before.

Upgrade: nothing to do.
