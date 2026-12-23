---
"@omega/core": patch
---

Fixed: when a tool of an MCP server is called, Omega no longer runs the `pattern` and `patternProperties` rules of its schema; the server that wrote them checks its own input, and its error goes back to the model as a failed call. The model still sees the rules, and Omega still checks everything else in the schema, such as types, required fields, enums, lengths and number limits.

Upgrade: nothing to do for a server that checks its input, as the protocol asks of it. If one of yours relies on Omega for a pattern, check it in the server. Patterns in the schemas of your own tools are checked as before.
